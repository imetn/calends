// 零依赖 SMTP 客户端：在 Docker / Node 入口实现与 Cloudflare 一致的 env.EMAIL 绑定。
// 仅负责向运维者配置的 SMTP 服务器提交由 worker/email.ts 生成的提醒邮件（支持 465 隐式 TLS、587 强制 STARTTLS、25 内网明文中继与 CID 内联图标）。
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP, connect as netConnect } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';

const EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const CONTENT_ID_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_RECIPIENTS = 20;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_QUEUED = 32;

const TLS_CERT_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
]);

function localError(message, code) {
  const err = new Error(message);
  err.smtpLocal = true;
  if (code) err.code = code;
  return err;
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

const DEFAULTS = {
  connectMs: 10_000,
  commandMs: 15_000,
  dataMs: 30_000,
  totalMs: 40_000,
};

const PORT_BY_TLS = {
  starttls: 587,
  implicit: 465,
  plain: 25,
};

/** 校验单个裸 ASCII 邮箱地址：拒绝控制字符、尖括号、逗号与非 ASCII，防止 RCPT TO / 邮件头注入 */
export function isEmailAddress(value) {
  if (typeof value !== 'string') return false;
  if (value.length < 3 || value.length > 254 || hasControlChar(value)) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!EMAIL_LOCAL_RE.test(local) || !EMAIL_DOMAIN_RE.test(domain)) return false;
  return domain.split('.').every((label) => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'));
}

function isValidHost(host) {
  if (!host || host.length > 253 || hasControlChar(host) || /\s/.test(host)) return false;
  if (host.includes('://') || host.includes('/') || host.includes('@') || host.includes('[') || host.includes(']')) return false;
  if (isIP(host)) return true;
  if (host.includes(':')) return false;
  return host
    .split('.')
    .every((label) => label.length > 0 && label.length <= 63 && /^[A-Za-z0-9-]+$/.test(label) && !label.startsWith('-') && !label.endsWith('-'));
}

/**
 * 解析并校验 SMTP 环境变量。
 * - 所有 SMTP_* 都未设置时返回 unconfigured；
 * - 只要设置了任一 SMTP_* 项，就做完整校验；有误时返回 invalid（绝不包含密码）以便账本照常启动并给出清晰诊断。
 */
export function parseSmtpConfig(env) {
  const rawHost = env.SMTP_HOST ?? '';
  const rawPort = env.SMTP_PORT ?? '';
  const rawTls = env.SMTP_TLS ?? '';
  const rawUser = env.SMTP_USER ?? '';
  const rawPass = env.SMTP_PASS ?? '';
  const anySmtp = [rawHost, rawPort, rawTls, rawUser, rawPass].some((v) => v !== '');
  if (!anySmtp) return { status: 'unconfigured' };

  const host = rawHost.trim();
  if (!host) return { status: 'invalid', error: 'SMTP_HOST is required when SMTP environment variables are set' };
  if (!isValidHost(host)) return { status: 'invalid', error: 'SMTP_HOST must be a bare hostname or IP address (no scheme, path, or port)' };

  const portText = rawPort.trim();
  let port;
  if (portText) {
    if (!/^\d+$/.test(portText)) return { status: 'invalid', error: 'SMTP_PORT must be an integer between 1 and 65535' };
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { status: 'invalid', error: 'SMTP_PORT must be between 1 and 65535' };
  }

  const tlsText = rawTls.trim().toLowerCase();
  let tls;
  if (tlsText) {
    if (tlsText !== 'starttls' && tlsText !== 'implicit' && tlsText !== 'plain') {
      return { status: 'invalid', error: 'SMTP_TLS must be one of: starttls, implicit, plain' };
    }
    tls = tlsText;
  } else {
    tls = port === 465 ? 'implicit' : 'starttls';
  }
  port ??= PORT_BY_TLS[tls];

  const user = rawUser.trim();
  const hasUser = user !== '';
  const hasPass = rawPass !== '';
  if (hasUser !== hasPass) return { status: 'invalid', error: 'SMTP_USER and SMTP_PASS must both be set or both omitted' };
  if (hasUser && hasControlChar(user)) return { status: 'invalid', error: 'SMTP_USER must not contain control characters' };
  if (hasUser && tls === 'plain') return { status: 'invalid', error: 'SMTP_TLS=plain does not allow SMTP authentication; use starttls or implicit' };

  const rawFrom = (env.MAIL_FROM ?? '').trim();
  const from = rawFrom || (hasUser && isEmailAddress(user) ? user : '');
  if (!from) return { status: 'invalid', error: 'MAIL_FROM is required (or set SMTP_USER to a valid sender email address)' };
  if (!isEmailAddress(from)) return { status: 'invalid', error: 'MAIL_FROM must be a single valid ASCII email address' };

  const fromName = (env.MAIL_FROM_NAME ?? '').trim();
  if (fromName && hasControlChar(fromName)) return { status: 'invalid', error: 'MAIL_FROM_NAME must not contain control characters' };

  return {
    status: 'configured',
    config: {
      host,
      port,
      tls,
      ...(hasUser ? { user, pass: rawPass } : {}),
    },
    from,
    ...(fromName ? { fromName } : {}),
  };
}

/** RFC 2047 UTF-8 Base64 编码：按码点切分使首行与续行均不超过 75 字符，天然杜绝 CRLF 注入 */
function encodeWord(text, firstLinePrefixLen = 0) {
  const firstBudget = Math.max(12, Math.floor((75 - firstLinePrefixLen - 12) / 4) * 3);
  const nextBudget = 42;
  const words = [];
  let chunk = '';
  let chunkBytes = 0;
  let limit = firstBudget;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (chunkBytes + len > limit && chunk) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
      chunk = '';
      chunkBytes = 0;
      limit = nextBudget;
    }
    chunk += ch;
    chunkBytes += len;
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
  return words.join('\r\n ');
}

function encodeSubject(subject) {
  if (typeof subject !== 'string' || hasControlChar(subject)) throw localError('Invalid email subject');
  if (/^[\x20-\x7e]*$/.test(subject) && !subject.includes('=?') && subject.length <= 68) return subject;
  return encodeWord(subject, 'Subject: '.length);
}

function encodeDisplayName(name) {
  if (hasControlChar(name)) throw localError('Invalid sender display name');
  if (/^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]*$/.test(name) && !name.includes('=?') && name.length <= 50) {
    return `"${name}"`;
  }
  return encodeWord(name, 'From: '.length);
}

function normalizeCrlf(raw) {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
}

function cleanBase64(b64) {
  const clean = b64.replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !BASE64_RE.test(clean)) return '';
  // 校验为规范 Base64（拒绝非零填充位等非规范输入）
  if (Buffer.from(clean, 'base64').toString('base64') !== clean) return '';
  return clean;
}

function wrapBase64(b64) {
  const clean = b64.replace(/\s+/g, '');
  const lines = [];
  for (let i = 0; i < clean.length; i += 76) lines.push(clean.slice(i, i + 76));
  return lines.join('\r\n');
}

function sanitizeHeaderToken(value, fallback) {
  const clean = String(value ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean && !/^\.+$/.test(clean) ? clean : fallback;
}

function validateContentId(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw !== 'string') throw localError('Invalid attachment Content-ID');
  const trimmed = raw.trim().replace(/^<|>$/g, '');
  if (!trimmed || trimmed.length > 254 || hasControlChar(trimmed) || !CONTENT_ID_RE.test(trimmed)) {
    throw localError('Invalid attachment Content-ID');
  }
  const at = trimmed.indexOf('@');
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..') || domain.includes('..')) {
    throw localError('Invalid attachment Content-ID');
  }
  return trimmed;
}

/** 规范化行尾为 CRLF，并对 DATA 中以 '.' 开头的行做 RFC 5321 dot-stuffing */
export function dotStuff(raw) {
  const crlf = normalizeCrlf(raw);
  const stuffed = crlf.replace(/(^|\r\n)\./g, '$1..');
  return stuffed.endsWith('\r\n') ? stuffed : `${stuffed}\r\n`;
}

/** 构造 RFC 5322 / 2045 / 2387 MIME 报文（纯函数，便于单测） */
export function buildMimeMessage(msg) {
  const fromEmail = (typeof msg.from === 'string' ? msg.from : (msg.from?.email ?? '')).trim();
  const fromName = typeof msg.from === 'string' ? '' : (msg.from?.name ?? '').trim();
  if (!isEmailAddress(fromEmail)) throw localError('Invalid sender email address');

  const rawTo = Array.isArray(msg.to) ? msg.to : [msg.to];
  const recipients = rawTo.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
  if (!recipients.length || recipients.length > MAX_RECIPIENTS || !recipients.every(isEmailAddress)) {
    throw localError('Invalid recipient email address');
  }

  const subject = encodeSubject(msg.subject ?? '');
  const text = normalizeCrlf(String(msg.text ?? ''));
  const html = normalizeCrlf(String(msg.html ?? ''));
  const fromDomain = fromEmail.slice(fromEmail.indexOf('@') + 1);
  const date = (msg.date instanceof Date ? msg.date : new Date()).toUTCString();
  const messageId = `<${randomUUID()}@${fromDomain}>`;
  let fromHeader = fromEmail;
  if (fromName) {
    const encodedName = encodeDisplayName(fromName);
    const singleLine = `${encodedName} <${fromEmail}>`;
    const lastLineLen = singleLine.slice(singleLine.lastIndexOf('\n') + 1).length + (encodedName.includes('\r\n') ? 0 : 'From: '.length);
    fromHeader = lastLineLen <= 78 ? singleLine : `${encodedName}\r\n <${fromEmail}>`;
  }
  const toSingle = recipients.join(', ');
  const toHeader = `To: ${toSingle}`.length <= 78 ? toSingle : recipients.join(',\r\n ');

  const altBoundary = `calends-alt-${randomBytes(12).toString('hex')}`;
  const altBody = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(text, 'utf8').toString('base64')),
    `--${altBoundary}`,
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(html, 'utf8').toString('base64')),
    `--${altBoundary}--`,
  ].join('\r\n');

  const validAttachments = [];
  for (const a of msg.attachments ?? []) {
    if (!a || typeof a.content !== 'string' || !a.content) continue;
    const type = String(a.type ?? '')
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)) continue;
    const content = cleanBase64(a.content);
    if (!content) continue;
    const cid = validateContentId(a.contentId);
    validAttachments.push({ ...a, type, content, cid });
  }

  const headers = [
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ];

  let body;
  if (validAttachments.length > 0) {
    const relBoundary = `calends-rel-${randomBytes(12).toString('hex')}`;
    headers.push(`Content-Type: multipart/related; type="multipart/alternative"; boundary="${relBoundary}"`);
    const parts = [`--${relBoundary}`, `Content-Type: multipart/alternative; boundary="${altBoundary}"`, '', altBody];
    for (const att of validAttachments) {
      const disposition = att.disposition === 'attachment' ? 'attachment' : 'inline';
      const filename = sanitizeHeaderToken(att.filename, 'asset');
      const partHeaders = [
        `--${relBoundary}`,
        `Content-Type: ${att.type}; name="${filename}"`,
        `Content-Disposition: ${disposition}; filename="${filename}"`,
        ...(att.cid ? [`Content-ID: <${att.cid}>`] : []),
        'Content-Transfer-Encoding: base64',
      ];
      parts.push(partHeaders.join('\r\n'), '', wrapBase64(att.content));
    }
    parts.push(`--${relBoundary}--`);
    body = parts.join('\r\n');
  } else {
    headers.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    body = altBody;
  }

  return {
    from: fromEmail,
    recipients,
    raw: `${headers.join('\r\n')}\r\n\r\n${body}\r\n`,
  };
}

/** 构造对外错误：只输出本地固定诊断与安全错误码，绝不回传 SMTP 服务端自由文本或远端证书原文，防止泄密或日志注入 */
function formatSmtpError(err, config) {
  const hostPort = `${config.host}:${config.port}`;
  if (err && typeof err === 'object' && 'smtpCode' in err) {
    const code = Number(err.smtpCode);
    if (code === 535) return new Error('SMTP authentication failed (535): check SMTP_USER and SMTP_PASS / app password');
    if (code === 501 || code === 553) return new Error(`SMTP sender rejected (${code}): MAIL_FROM may need to match SMTP_USER`);
    if (code === 554) return new Error('SMTP server rejected the message (554)');
    return new Error(`SMTP ${err.stage ?? 'command'} failed (${code})`);
  }
  const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
  const rawMsg = err instanceof Error ? err.message : '';
  if (err && typeof err === 'object' && err.stage === 'greeting' && /timed out/i.test(rawMsg) && config.port === 465 && config.tls !== 'implicit') {
    return new Error(`SMTP greeting timed out on ${hostPort}: port 465 usually requires SMTP_TLS=implicit`);
  }
  if (err && typeof err === 'object' && err.smtpLocal && rawMsg) {
    return new Error(rawMsg);
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT'
  ) {
    return new Error(`Cannot connect to SMTP server ${hostPort} (${code})`);
  }
  if (TLS_CERT_CODES.has(code) || /self-signed|unable to verify|certificate|altname|hostname\/ip does not match/i.test(rawMsg)) {
    return new Error(`SMTP TLS certificate verification failed on ${hostPort}${code ? ` (${code})` : ''}`);
  }
  if (/wrong version number|packet length too long|ssl routines/i.test(rawMsg) || code.startsWith('ERR_SSL_')) {
    return new Error(`SMTP TLS handshake failed on ${hostPort}: port and SMTP_TLS mode may not match (use implicit for 465, starttls for 587)`);
  }
  return new Error(`SMTP delivery failed on ${hostPort}${code ? ` (${code})` : ''}`);
}

function ehloLiteral(socket) {
  let addr = socket.localAddress || '127.0.0.1';
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (isIP(addr) === 4) return `[${addr}]`;
  if (isIP(addr) === 6) return `[IPv6:${addr}]`;
  return '[127.0.0.1]';
}

function createLineReader(socket) {
  // 按原始字节缓冲，保证 64 KiB 上限与 STARTTLS 前待处理字节检查精确到单字节，不受多字节 UTF-8 分片影响
  let rawBuf = Buffer.alloc(0);
  let closedErr = null;
  let waiting = null;

  const fail = (err) => {
    if (!closedErr) closedErr = err;
    if (waiting) {
      const { reject, timer } = waiting;
      waiting = null;
      clearTimeout(timer);
      reject(err);
    }
  };

  const tryResolve = () => {
    if (!waiting) return;
    while (true) {
      const idx = rawBuf.indexOf(0x0a);
      if (idx < 0) return;
      const lineLen = idx + 1;
      let end = idx;
      if (end > 0 && rawBuf[end - 1] === 0x0d) end--;
      const line = rawBuf.subarray(0, end).toString('utf8');
      rawBuf = rawBuf.subarray(lineLen);
      waiting.bytes += lineLen;
      if (waiting.bytes > MAX_REPLY_BYTES) {
        socket.destroy();
        fail(localError('SMTP reply exceeded size limit'));
        return;
      }
      // RFC 5321 §4.2 允许无附带文本的裸状态码（如 220\r\n、250\r\n）
      const m = /^(\d{3})(?:([ -])(.*))?$/.exec(line);
      if (!m) {
        socket.destroy();
        fail(localError('Unexpected SMTP reply from server'));
        return;
      }
      const code = Number(m[1]);
      if (waiting.code !== null && waiting.code !== code) {
        socket.destroy();
        fail(localError('Inconsistent SMTP multi-line reply code'));
        return;
      }
      waiting.code = code;
      waiting.lines.push(m[3] ?? '');
      const sep = m[2] ?? ' ';
      if (sep === ' ') {
        const done = waiting;
        waiting = null;
        clearTimeout(done.timer);
        done.resolve({ code: done.code, lines: done.lines, message: done.lines.join(' ') });
        return;
      }
    }
  };

  const onData = (chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const totalBytes = (waiting ? waiting.bytes : 0) + rawBuf.length + bytes.length;
    if (totalBytes > MAX_REPLY_BYTES) {
      socket.destroy();
      fail(localError('SMTP reply exceeded size limit'));
      return;
    }
    rawBuf = rawBuf.length ? Buffer.concat([rawBuf, bytes]) : bytes;
    tryResolve();
  };
  const onError = (err) => fail(err);
  const onClose = () => fail(localError('SMTP connection closed unexpectedly'));

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  return {
    read(timeoutMs, stage) {
      if (closedErr) return Promise.reject(closedErr);
      if (waiting) return Promise.reject(localError('Concurrent SMTP read'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const e = localError(`SMTP ${stage} timed out`, 'ETIMEDOUT');
          e.stage = stage;
          socket.destroy(e);
          fail(e);
        }, timeoutMs);
        timer.unref?.();
        waiting = { resolve, reject, timer, code: null, lines: [], bytes: 0 };
        tryResolve();
      });
    },
    hasPendingData() {
      return rawBuf.length > 0;
    },
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (waiting) {
        clearTimeout(waiting.timer);
        waiting = null;
      }
    },
  };
}

function writeAll(socket, data) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      socket.off('error', onError);
      reject(err);
    };
    socket.once('error', onError);
    socket.write(data, 'utf8', (err) => {
      socket.off('error', onError);
      if (err) reject(err);
      else resolve();
    });
  });
}

function tlsConnectOptions(config, tlsOptions, extra = {}) {
  const ip = Boolean(isIP(config.host));
  // RFC 6066 禁止在 SNI 中传 IP 字面量；对 IP 主机改用显式 checkServerIdentity 校验证书 IP SAN，避免 Node 在无 servername 时回退校验 'localhost'
  return {
    rejectUnauthorized: true,
    ...(ip ? { checkServerIdentity: (_host, cert) => checkServerIdentity(config.host, cert) } : { servername: config.host }),
    ...tlsOptions,
    ...extra,
  };
}

function openSocket(config, connectMs, tlsOptions, onSocket) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(sock);
    };
    const sock =
      config.tls === 'implicit'
        ? tlsConnect(tlsConnectOptions(config, tlsOptions, { host: config.host, port: config.port }))
        : netConnect({ host: config.host, port: config.port });
    onSocket?.(sock);

    const readyEvent = config.tls === 'implicit' ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      const e = localError(`SMTP connection timed out (${config.host}:${config.port})`, 'ETIMEDOUT');
      sock.destroy();
      done(e);
    }, connectMs);
    timer.unref?.();
    sock.once(readyEvent, () => done(null, sock));
    sock.once('error', (err) => done(err));
    sock.once('close', () => done(localError(`SMTP connection closed during handshake (${config.host}:${config.port})`)));
  });
}

function upgradeStartTls(socket, config, connectMs, tlsOptions, onSocket) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(sock);
    };
    const tlsSock = tlsConnect(tlsConnectOptions(config, tlsOptions, { socket }));
    onSocket?.(tlsSock);
    const timer = setTimeout(() => {
      const e = localError(`SMTP STARTTLS handshake timed out (${config.host}:${config.port})`, 'ETIMEDOUT');
      tlsSock.destroy();
      done(e);
    }, connectMs);
    timer.unref?.();
    tlsSock.once('secureConnect', () => done(null, tlsSock));
    tlsSock.once('error', (err) => done(err));
    tlsSock.once('close', () => done(localError(`SMTP STARTTLS closed during handshake (${config.host}:${config.port})`)));
  });
}

function parseCapabilities(lines) {
  let starttls = false;
  const auth = new Set();
  for (const line of lines.slice(1)) {
    const upper = line.trim().toUpperCase();
    if (upper === 'STARTTLS') starttls = true;
    const m = /^AUTH(?: |=)(.+)$/.exec(upper);
    if (m) {
      for (const mech of m[1].split(/\s+/)) if (mech) auth.add(mech);
    }
  }
  return { starttls, auth };
}

function expectCode(reply, allowed, stage) {
  if (!allowed.includes(reply.code)) {
    const err = new Error(`SMTP ${stage} failed (${reply.code})`);
    err.smtpCode = reply.code;
    err.stage = stage;
    throw err;
  }
  return reply;
}

/** 创建实现 EmailBinding 的 SMTP 发送器；密码仅保存在闭包内，单进程串行发信并支持停机中止 */
export function createSmtpBinding(config, opts = {}) {
  const timeouts = { ...DEFAULTS, ...opts.timeouts };
  const tlsOptions = opts.tlsOptions ?? {};
  let closing = false;
  const activeSockets = new Set();
  let queued = 0;
  let tail = Promise.resolve();

  function trackSocket(sock) {
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
    if (closing && !sock.destroyed) {
      sock.destroy(localError('SMTP transport closed on shutdown'));
    }
  }

  async function deliverOnce(msg, deadline) {
    if (closing) throw localError('SMTP transport is shutting down');
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw localError(`SMTP delivery timed out after ${Math.round(timeouts.totalMs / 1000)}s`, 'ETIMEDOUT');
    }
    const mime = buildMimeMessage(msg);
    const createdSockets = new Set();
    let socket = null;
    let reader = null;
    let totalTimer = null;

    const register = (sock) => {
      createdSockets.add(sock);
      trackSocket(sock);
    };

    const destroyAll = (err) => {
      for (const s of createdSockets) {
        if (!s.destroyed) s.destroy(err);
      }
    };

    const totalPromise = new Promise((_, reject) => {
      totalTimer = setTimeout(() => {
        const e = localError(`SMTP delivery timed out after ${Math.round(timeouts.totalMs / 1000)}s`, 'ETIMEDOUT');
        destroyAll(e);
        reject(e);
      }, remainingMs);
      totalTimer.unref?.();
    });

    const deliverRun = (async () => {
      socket = await openSocket(config, timeouts.connectMs, tlsOptions, register);
      reader = createLineReader(socket);

      const cmd = async (line, allowed, stage, timeoutMs = timeouts.commandMs) => {
        await writeAll(socket, `${line}\r\n`);
        return expectCode(await reader.read(timeoutMs, stage), allowed, stage);
      };

      expectCode(await reader.read(timeouts.commandMs, 'greeting'), [220], 'greeting');

      const heloHost = ehloLiteral(socket);
      let ehlo = await cmd(`EHLO ${heloHost}`, [250], 'EHLO');
      let caps = parseCapabilities(ehlo.lines);

      if (config.tls === 'starttls') {
        if (!caps.starttls) {
          throw localError(`SMTP server ${config.host}:${config.port} does not support STARTTLS`);
        }
        await cmd('STARTTLS', [220], 'STARTTLS');
        if (reader.hasPendingData()) {
          throw localError('Unexpected pipelined data before STARTTLS upgrade');
        }
        reader.detach();
        socket = await upgradeStartTls(socket, config, timeouts.connectMs, tlsOptions, register);
        reader = createLineReader(socket);
        // RFC 3207：TLS 升级后必须重新 EHLO 以获取加密后的服务端能力
        ehlo = await cmd(`EHLO ${heloHost}`, [250], 'EHLO');
        caps = parseCapabilities(ehlo.lines);
      }

      if (config.user) {
        if (caps.auth.has('PLAIN') || (!caps.auth.has('LOGIN') && caps.auth.size === 0)) {
          const token = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, 'utf8').toString('base64');
          // RFC 4954：初始响应超长时改走两步挑战应答，避免超出 RFC 5321 单行 512 字节限制
          if (`AUTH PLAIN ${token}`.length <= 500) {
            await cmd(`AUTH PLAIN ${token}`, [235], 'AUTH');
          } else {
            await cmd('AUTH PLAIN', [334], 'AUTH');
            await cmd(token, [235], 'AUTH');
          }
        } else if (caps.auth.has('LOGIN')) {
          await cmd('AUTH LOGIN', [334], 'AUTH');
          await cmd(Buffer.from(config.user, 'utf8').toString('base64'), [334], 'AUTH');
          await cmd(Buffer.from(config.pass, 'utf8').toString('base64'), [235], 'AUTH');
        } else {
          // 固定诊断：绝不回传服务端宣称的 AUTH 机制自由文本
          throw localError('SMTP server does not advertise PLAIN or LOGIN authentication');
        }
      }

      await cmd(`MAIL FROM:<${mime.from}>`, [250], 'MAIL FROM');
      for (const rcpt of mime.recipients) {
        await cmd(`RCPT TO:<${rcpt}>`, [250, 251], 'RCPT TO');
      }
      await cmd('DATA', [354], 'DATA');
      await writeAll(socket, `${dotStuff(mime.raw)}.\r\n`);
      expectCode(await reader.read(timeouts.dataMs, 'DATA'), [250], 'DATA');
    })();

    try {
      await Promise.race([deliverRun, totalPromise]);
      // DATA 收到 250 即已确认入队：立刻解除总超时，礼貌 QUIT 的超时或失败绝不把已发送邮件判成失败
      clearTimeout(totalTimer);
      totalTimer = null;
      if (socket && !socket.destroyed && reader && !closing) {
        await (async () => {
          await writeAll(socket, 'QUIT\r\n');
          await reader.read(Math.min(2_000, timeouts.commandMs), 'QUIT');
        })().catch(() => {});
      }
    } catch (err) {
      throw formatSmtpError(err, config);
    } finally {
      if (totalTimer !== null) clearTimeout(totalTimer);
      reader?.detach();
      destroyAll();
      // 避免 deliverRun 在超时竞态后产生未捕获 rejection
      deliverRun.catch(() => {});
    }
  }

  return {
    kind: 'smtp',
    supportsInlineAttachments: true,
    send(msg) {
      if (closing) return Promise.reject(localError('SMTP transport is shutting down'));
      if (queued >= MAX_QUEUED) return Promise.reject(localError('SMTP delivery queue is full'));
      const deadline = Date.now() + timeouts.totalMs;
      queued++;
      const next = tail.then(
        () => deliverOnce(msg, deadline),
        () => deliverOnce(msg, deadline),
      );
      tail = next.catch(() => {});
      return next.finally(() => {
        queued--;
      });
    },
    close() {
      closing = true;
      for (const sock of activeSockets) {
        if (!sock.destroyed) sock.destroy(localError('SMTP transport closed on shutdown'));
      }
    },
  };
}
