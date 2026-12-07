// 原生 SMTP 适配器单测与本地 mock TCP/TLS/STARTTLS 端到端测试（全程 loopback，不连外网）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { TLSSocket, createServer as tlsServer } from 'node:tls';
import { buildMimeMessage, createSmtpBinding, dotStuff, isEmailAddress, parseSmtpConfig } from '../docker/smtp.mjs';

let certDir;
let keyPem;
let certPem;
let wrongKeyPem;
let wrongCertPem;

function makeCert(prefix, cn, san) {
  const keyPath = join(certDir, `${prefix}-key.pem`);
  const certPath = join(certDir, `${prefix}-cert.pem`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      `/CN=${cn}`,
      '-addext',
      `subjectAltName=${san}`,
    ],
    { stdio: 'pipe' },
  );
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}

before(() => {
  certDir = mkdtempSync(join(tmpdir(), 'calends-smtp-cert-'));
  // 仅包含 IP:127.0.0.1（无 DNS:localhost），确保测试真正覆盖 IP SAN 校验而不是误落到 localhost
  const ok = makeCert('ip-only', 'not-localhost', 'IP:127.0.0.1');
  keyPem = ok.key;
  certPem = ok.cert;
  // 错误 IP SAN（带 CN=localhost），确保连接 127.0.0.1 时必须被拒绝
  const wrong = makeCert('wrong-ip', 'localhost', 'IP:127.0.0.2');
  wrongKeyPem = wrong.key;
  wrongCertPem = wrong.cert;
});

after(() => {
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

/** 轻量可控的本地 mock SMTP 服务端：支持 plain、STARTTLS、implicit TLS、分片/裸/非法多行响应、AUTH PLAIN(含两步)/LOGIN 与超时模拟 */
function startMockSmtp(opts = {}) {
  const {
    implicitTls = false,
    advertiseStartTls = true,
    authMechs = ['PLAIN', 'LOGIN'],
    expectUser,
    expectPass,
    echoPassOn535 = false,
    chunkBanner = false,
    bareReplies = false,
    mismatchBanner = false,
    oversizedBanner = false,
    stallStage = null,
    rejectCode = null,
    serverKey = keyPem,
    serverCert = certPem,
  } = opts;

  const sessions = [];

  const handleConn = (rawSock) => {
    const sess = {
      commands: [],
      ehloCount: 0,
      upgraded: implicitTls,
      authMethod: null,
      authTwoStep: false,
      authUser: null,
      authPass: null,
      mailFrom: null,
      rcptTo: [],
      data: '',
    };
    sessions.push(sess);

    let sock = rawSock;
    let buf = '';
    let state = 'cmd';
    let loginStep = 0;

    const write = (s) => {
      if (!sock.destroyed) sock.write(s);
    };

    const sendBanner = () => {
      if (stallStage === 'greeting') return;
      if (mismatchBanner) {
        write('550-error line\r\n220 sneak ok\r\n');
        return;
      }
      if (oversizedBanner) {
        // 每行 100 字节，累计超过 64 KiB
        const line = `220-${'x'.repeat(94)}\r\n`;
        for (let i = 0; i < 700; i++) write(line);
        write('220 end\r\n');
        return;
      }
      if (bareReplies) {
        write('220\r\n');
        return;
      }
      if (chunkBanner) {
        write('220-mock.local ');
        setTimeout(() => write('ESMTP\r\n220 ready\r\n'), 10);
      } else {
        write('220 mock.local ESMTP ready\r\n');
      }
    };

    const verifyPlain = (token) => {
      const decoded = Buffer.from(token.trim(), 'base64').toString('utf8');
      const [, u, p] = decoded.split('\u0000');
      sess.authUser = u;
      sess.authPass = p;
      if (u === expectUser && p === expectPass) write('235 2.7.0 OK\r\n');
      else write(`535 5.7.8 bad credentials${echoPassOn535 ? ` leaked:${p}` : ''}\r\n`);
    };

    const onLine = (line) => {
      if (state === 'data') {
        if (line === '.') {
          state = 'cmd';
          if (stallStage === 'data') return;
          if (rejectCode) write(`${rejectCode} rejected by mock\r\n`);
          else write(bareReplies ? '250\r\n' : '250 2.0.0 queued\r\n');
          return;
        }
        sess.data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
        return;
      }

      if (state === 'plain') {
        state = 'cmd';
        verifyPlain(line);
        return;
      }

      if (state === 'login') {
        if (loginStep === 1) {
          sess.authUser = Buffer.from(line.trim(), 'base64').toString('utf8');
          loginStep = 2;
          write('334 UGFzc3dvcmQ6\r\n');
          return;
        }
        sess.authPass = Buffer.from(line.trim(), 'base64').toString('utf8');
        state = 'cmd';
        loginStep = 0;
        if (sess.authUser === expectUser && sess.authPass === expectPass) write('235 2.7.0 OK\r\n');
        else write(`535 5.7.8 bad credentials${echoPassOn535 ? ` leaked:${sess.authPass}` : ''}\r\n`);
        return;
      }

      sess.commands.push(line);
      const upper = line.toUpperCase();

      if (upper.startsWith('EHLO ')) {
        sess.ehloCount++;
        if (bareReplies && !advertiseStartTls && !authMechs.length) {
          write('250\r\n');
          return;
        }
        const caps = ['250-mock.local'];
        if (!sess.upgraded && advertiseStartTls) caps.push('250-STARTTLS');
        if (authMechs.length && (sess.upgraded || !advertiseStartTls)) caps.push(`250-AUTH ${authMechs.join(' ')}`);
        caps.push('250 SIZE 10485760');
        write(`${caps.join('\r\n')}\r\n`);
        return;
      }
      if (upper === 'STARTTLS') {
        if (!advertiseStartTls) {
          write('502 STARTTLS unavailable\r\n');
          return;
        }
        write('220 Ready to start TLS\r\n');
        sock.off('data', onData);
        const upgraded = new TLSSocket(sock, { isServer: true, key: serverKey, cert: serverCert });
        sock = upgraded;
        sess.upgraded = true;
        buf = '';
        sock.on('data', onData);
        sock.on('error', () => {});
        return;
      }
      if (upper === 'AUTH PLAIN') {
        sess.authMethod = 'PLAIN';
        sess.authTwoStep = true;
        state = 'plain';
        write('334 \r\n');
        return;
      }
      if (upper.startsWith('AUTH PLAIN ')) {
        sess.authMethod = 'PLAIN';
        verifyPlain(line.slice(11));
        return;
      }
      if (upper === 'AUTH LOGIN') {
        sess.authMethod = 'LOGIN';
        state = 'login';
        loginStep = 1;
        write('334 VXNlcm5hbWU6\r\n');
        return;
      }
      if (upper.startsWith('MAIL FROM:')) {
        sess.mailFrom = line.slice(10).trim();
        write(bareReplies ? '250\r\n' : '250 OK\r\n');
        return;
      }
      if (upper.startsWith('RCPT TO:')) {
        sess.rcptTo.push(line.slice(8).trim());
        write(bareReplies ? '250\r\n' : '250 OK\r\n');
        return;
      }
      if (upper === 'DATA') {
        state = 'data';
        write('354 Start mail input\r\n');
        return;
      }
      if (upper === 'QUIT') {
        if (stallStage === 'quit') return;
        write('221 Bye\r\n');
        sock.end();
        return;
      }
      write('500 Unknown command\r\n');
    };

    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        onLine(line);
      }
    };

    sock.on('data', onData);
    sock.on('error', () => {});
    sendBanner();
  };

  const server = implicitTls ? tlsServer({ key: serverKey, cert: serverCert }, handleConn) : netServer(handleConn);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        sessions,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function decodeRfc2047(headerVal) {
  return headerVal.replace(/=\?UTF-8\?B\?([^?]+)\?=(?:\r\n )?/gi, (_, b64) => Buffer.from(b64, 'base64').toString('utf8'));
}

test('parseSmtpConfig：未配置、默认推断、自动复用发件人与各类非法配置校验', () => {
  assert.deepEqual(parseSmtpConfig({}), { status: 'unconfigured' });
  assert.deepEqual(parseSmtpConfig({ MAIL_FROM: 'only@example.test' }), { status: 'unconfigured' });

  // 最小配置：仅 SMTP_HOST + SMTP_USER + SMTP_PASS，自动推断 587 starttls 并复用 SMTP_USER 为 MAIL_FROM，密码保留首尾空格
  const minimal = parseSmtpConfig({
    SMTP_HOST: 'smtp.example.test',
    SMTP_USER: 'me@example.test',
    SMTP_PASS: '  pass with spaces  ',
  });
  assert.equal(minimal.status, 'configured');
  assert.deepEqual(minimal.config, {
    host: 'smtp.example.test',
    port: 587,
    tls: 'starttls',
    user: 'me@example.test',
    pass: '  pass with spaces  ',
  });
  assert.equal(minimal.from, 'me@example.test');

  // 端口 465 自动推断 implicit；显式 plain 默认端口 25
  assert.equal(parseSmtpConfig({ SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', MAIL_FROM: 'a@b.test' }).config.tls, 'implicit');
  assert.equal(parseSmtpConfig({ SMTP_HOST: '127.0.0.1', SMTP_TLS: 'plain', MAIL_FROM: 'a@b.test' }).config.port, 25);

  // 非法配置均返回 invalid 且绝不泄露密码
  for (const [label, env] of [
    ['缺 host', { SMTP_USER: 'a@b.test', SMTP_PASS: 'secret-1' }],
    ['host 带协议', { SMTP_HOST: 'smtp://mail.test', MAIL_FROM: 'a@b.test' }],
    ['host 带端口', { SMTP_HOST: 'mail.test:587', MAIL_FROM: 'a@b.test' }],
    ['非法端口', { SMTP_HOST: 'mail.test', SMTP_PORT: '99999', MAIL_FROM: 'a@b.test' }],
    ['非法模式', { SMTP_HOST: 'mail.test', SMTP_TLS: 'ssl', MAIL_FROM: 'a@b.test' }],
    ['半套认证', { SMTP_HOST: 'mail.test', SMTP_USER: 'a@b.test', MAIL_FROM: 'a@b.test' }],
    ['明文禁止认证', { SMTP_HOST: '127.0.0.1', SMTP_TLS: 'plain', SMTP_USER: 'a@b.test', SMTP_PASS: 'secret-plain', MAIL_FROM: 'a@b.test' }],
    ['缺发件人', { SMTP_HOST: 'mail.test', SMTP_USER: 'not-an-email', SMTP_PASS: 'secret-2' }],
    ['发件人含 CRLF', { SMTP_HOST: 'mail.test', MAIL_FROM: 'a@b.test\r\nBcc: evil@x.test' }],
    ['显示名含换行', { SMTP_HOST: 'mail.test', MAIL_FROM: 'a@b.test', MAIL_FROM_NAME: 'Calends\nEvil' }],
  ]) {
    const r = parseSmtpConfig(env);
    assert.equal(r.status, 'invalid', label);
    assert.ok(!r.error.includes('secret-'), `${label} leaked secret`);
  }

  assert.equal(isEmailAddress('user+tag@sub.example.test'), true);
  assert.equal(isEmailAddress('bad\r\n@example.test'), false);
  assert.equal(isEmailAddress('<user@example.test>'), false);
});

test('buildMimeMessage 与 dotStuff：UTF-8 编码、RFC 5322 头、CRLF 注入拦截、CID 附件与行首点转义', () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const built = buildMimeMessage({
    from: { email: 'sender@example.test', name: '订阅账本 Calends' },
    to: 'owner@example.test',
    subject: '订阅提醒｜Claude Pro 明天扣款 ¥144.80',
    text: '第一行\n.单独点开头行\n第三行',
    html: '<p>Hello <img src="cid:calends-logo@calends"></p>',
    attachments: [{ content: png.toString('base64'), filename: 'icon-192.png', type: 'image/png', disposition: 'inline', contentId: 'calends-logo@calends' }],
  });

  assert.equal(built.from, 'sender@example.test');
  assert.deepEqual(built.recipients, ['owner@example.test']);
  assert.match(built.raw, /^Date: /m);
  assert.match(built.raw, /^Message-ID: <[^@\r\n]+@example\.test>\r\n/m);
  assert.match(built.raw, /^MIME-Version: 1\.0\r\n/m);
  assert.match(built.raw, /^Auto-Submitted: auto-generated\r\n/m);
  assert.match(built.raw, /^Content-Type: multipart\/related; type="multipart\/alternative"; boundary="/m);
  assert.match(built.raw, /Content-Type: multipart\/alternative;/);
  assert.match(built.raw, /Content-ID: <calends-logo@calends>/);
  assert.match(built.raw, /Content-Disposition: inline; filename="icon-192\.png"/);

  // 文本与 HTML 在 Base64 编码前已规范化为 CRLF（RFC 2045）
  const plainPart = built.raw.match(/Content-Type: text\/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)\r\n--/);
  assert.ok(plainPart);
  assert.equal(Buffer.from(plainPart[1].replace(/\s+/g, ''), 'base64').toString('utf8'), '第一行\r\n.单独点开头行\r\n第三行');

  // 所有头行不超过 78 字符（含超长中文标题）
  const headerBlock = built.raw.split('\r\n\r\n')[0];
  for (const line of headerBlock.split('\r\n')) {
    if (line.startsWith('Subject:') || line.startsWith(' ')) assert.ok(line.length <= 78, `header line too long: ${line.length}`);
  }

  // 非法 Content-ID（缺 @ 或含控制字符/空白）拒绝；非规范 Base64 附件安全跳过；多收件人 To 头折行
  for (const badCid of ['bad id\r\nX-Inject: 1', 'no-at-sign', '.bad@calends']) {
    assert.throws(() =>
      buildMimeMessage({
        from: 'a@b.test',
        to: 'c@d.test',
        subject: 'Hi',
        text: 't',
        html: '<p>h</p>',
        attachments: [{ content: png.toString('base64'), filename: 'a.png', type: 'image/png', disposition: 'inline', contentId: badCid }],
      }),
    );
  }
  for (const nonCanonical of ['not-valid-base64!!!', 'AB==']) {
    const badAtt = buildMimeMessage({
      from: 'a@b.test',
      to: 'c@d.test',
      subject: 'Hi',
      text: 't',
      html: '<p>h</p>',
      attachments: [{ content: nonCanonical, filename: 'a.png', type: 'image/png', disposition: 'inline', contentId: 'ok@calends' }],
    });
    assert.match(badAtt.raw, /^Content-Type: multipart\/alternative;/m);
  }
  const manyTo = buildMimeMessage({
    from: 'a@b.test',
    to: ['first.recipient@example.test', 'second.recipient@example.test', 'third.recipient@example.test'],
    subject: 'Hi',
    text: 't',
    html: '<p>h</p>',
  });
  assert.match(manyTo.raw, /^To: first\.recipient@example\.test,\r\n second\.recipient@example\.test,\r\n third\.recipient@example\.test\r\n/m);

  const subjMatch = built.raw.match(/^Subject: (.+(?:\r\n .+)*)\r\n/m);
  assert.ok(subjMatch);
  assert.equal(decodeRfc2047(subjMatch[1]), '订阅提醒｜Claude Pro 明天扣款 ¥144.80');

  // CRLF 注入必须拒绝
  assert.throws(() => buildMimeMessage({ from: 'a@b.test', to: 'c@d.test', subject: 'Hi\r\nBcc: evil@x.test', text: 't', html: '<p>h</p>' }));
  assert.throws(() => buildMimeMessage({ from: 'a@b.test', to: 'c@d.test\r\nRCPT TO:<evil@x.test>', subject: 'Hi', text: 't', html: '<p>h</p>' }));

  // dotStuff 正确转义行首点
  assert.equal(dotStuff('a\n.b\n..\nc'), 'a\r\n..b\r\n...\r\nc\r\n');
});

test('SMTP 客户端：STARTTLS(587) 升级后重发 EHLO + AUTH PLAIN，不宣告 STARTTLS 时拒绝降级', async () => {
  const srv = await startMockSmtp({
    advertiseStartTls: true,
    authMechs: ['PLAIN'],
    expectUser: 'calends@example.test',
    expectPass: 'fictional-app-pass',
  });
  try {
    const binding = createSmtpBinding(
      { host: '127.0.0.1', port: srv.port, tls: 'starttls', user: 'calends@example.test', pass: 'fictional-app-pass' },
      { tlsOptions: { ca: certPem } },
    );
    const png = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6]);
    await binding.send({
      from: { email: 'calends@example.test', name: '订阅账本' },
      to: 'owner@example.test',
      subject: 'STARTTLS 中文测试',
      text: 'plain body',
      html: '<img src="cid:logo@calends">',
      attachments: [{ content: png.toString('base64'), filename: 'logo.png', type: 'image/png', disposition: 'inline', contentId: 'logo@calends' }],
    });
    assert.equal(srv.sessions.length, 1);
    const s = srv.sessions[0];
    assert.equal(s.upgraded, true);
    assert.equal(s.ehloCount, 2, 'STARTTLS 升级后必须重新 EHLO');
    assert.equal(s.authMethod, 'PLAIN');
    assert.equal(s.authUser, 'calends@example.test');
    assert.equal(s.authPass, 'fictional-app-pass');
    assert.equal(s.mailFrom, '<calends@example.test>');
    assert.deepEqual(s.rcptTo, ['<owner@example.test>']);
    assert.ok(s.data.includes('Content-ID: <logo@calends>'));
    assert.ok(s.data.includes(png.toString('base64')));

    // 未信任自签证书必须拒绝
    const untrusted = createSmtpBinding({ host: '127.0.0.1', port: srv.port, tls: 'starttls', user: 'calends@example.test', pass: 'fictional-app-pass' });
    await assert.rejects(
      untrusted.send({ from: 'calends@example.test', to: 'owner@example.test', subject: 'x', text: 't', html: '<p>h</p>' }),
      /self-signed|unable to verify|certificate/i,
    );
  } finally {
    await srv.close();
  }

  // 服务端不宣告 STARTTLS 时绝不降级明文
  const noTlsSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [] });
  try {
    const binding = createSmtpBinding({ host: '127.0.0.1', port: noTlsSrv.port, tls: 'starttls' });
    await assert.rejects(
      binding.send({ from: 'a@example.test', to: 'b@example.test', subject: 'x', text: 't', html: '<p>h</p>' }),
      /does not support STARTTLS/,
    );
    assert.equal(noTlsSrv.sessions[0].mailFrom, null);
  } finally {
    await noTlsSrv.close();
  }
});

test('SMTP 客户端：Implicit TLS(465) + AUTH LOGIN 回退、535 脱敏不泄密、Plain 分片响应与超时保护', async () => {
  // 465 implicit TLS + AUTH LOGIN
  const tlsSrv = await startMockSmtp({
    implicitTls: true,
    authMechs: ['LOGIN'],
    expectUser: 'qq@example.test',
    expectPass: 'my-secret-pass-999',
    echoPassOn535: true,
  });
  try {
    const ok = createSmtpBinding(
      { host: '127.0.0.1', port: tlsSrv.port, tls: 'implicit', user: 'qq@example.test', pass: 'my-secret-pass-999' },
      { tlsOptions: { ca: certPem } },
    );
    await ok.send({ from: 'qq@example.test', to: 'to@example.test', subject: '465 ok', text: 'ok', html: '<p>ok</p>' });
    assert.equal(tlsSrv.sessions[0].authMethod, 'LOGIN');

    // 535 错误不得包含原始密码或 base64 密码
    const badPass = 'wrong-secret-xyz';
    const bad = createSmtpBinding(
      { host: '127.0.0.1', port: tlsSrv.port, tls: 'implicit', user: 'qq@example.test', pass: badPass },
      { tlsOptions: { ca: certPem } },
    );
    await assert.rejects(bad.send({ from: 'qq@example.test', to: 'to@example.test', subject: 'fail', text: 't', html: '<p>h</p>' }), (err) => {
      assert.match(err.message, /535/);
      assert.ok(!err.message.includes(badPass));
      assert.ok(!err.message.includes(Buffer.from(badPass).toString('base64')));
      return true;
    });
  } finally {
    await tlsSrv.close();
  }

  // Plain 模式分片多行欢迎语
  const plainSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], chunkBanner: true });
  try {
    const plain = createSmtpBinding({ host: '127.0.0.1', port: plainSrv.port, tls: 'plain' });
    await plain.send({ from: 'a@example.test', to: 'b@example.test', subject: 'plain', text: 'body', html: '<p>body</p>' });
    assert.equal(plainSrv.sessions[0].mailFrom, '<a@example.test>');
  } finally {
    await plainSrv.close();
  }

  // DATA 卡死必须在超时内中断并释放连接
  const stallSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], stallStage: 'data' });
  try {
    const slow = createSmtpBinding(
      { host: '127.0.0.1', port: stallSrv.port, tls: 'plain' },
      { timeouts: { connectMs: 500, commandMs: 500, dataMs: 150, totalMs: 400 } },
    );
    const t0 = Date.now();
    await assert.rejects(slow.send({ from: 'a@example.test', to: 'b@example.test', subject: 'stall', text: 't', html: '<p>h</p>' }), /timed out/i);
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await stallSrv.close();
  }
});

test('SMTP 客户端回归：IP 证书不匹配拒绝、裸响应/错码/超长多行拦截、QUIT 卡死不反转 250、空格/Unicode/超长密码与停机中止握手', async () => {
  // 1. 证书 IP SAN 不匹配（证书为 127.0.0.2 + CN=localhost，但连 127.0.0.1）：STARTTLS 与 implicit 都必须拒绝，且不回传远端证书原文
  const wrongStartTls = await startMockSmtp({ advertiseStartTls: true, authMechs: [], serverKey: wrongKeyPem, serverCert: wrongCertPem });
  const wrongImplicit = await startMockSmtp({ implicitTls: true, authMechs: [], serverKey: wrongKeyPem, serverCert: wrongCertPem });
  try {
    const b1 = createSmtpBinding({ host: '127.0.0.1', port: wrongStartTls.port, tls: 'starttls' }, { tlsOptions: { ca: wrongCertPem } });
    await assert.rejects(b1.send({ from: 'a@example.test', to: 'b@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), (err) => {
      assert.match(err.message, /SMTP TLS certificate verification failed/);
      assert.ok(!err.message.includes('127.0.0.2'), 'must not forward untrusted cert SAN');
      return true;
    });
    const b2 = createSmtpBinding({ host: '127.0.0.1', port: wrongImplicit.port, tls: 'implicit' }, { tlsOptions: { ca: wrongCertPem } });
    await assert.rejects(b2.send({ from: 'a@example.test', to: 'b@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), (err) => {
      assert.match(err.message, /SMTP TLS certificate verification failed/);
      assert.ok(!err.message.includes('127.0.0.2'), 'must not forward untrusted cert SAN');
      return true;
    });
  } finally {
    await wrongStartTls.close();
    await wrongImplicit.close();
  }

  // 2. 裸状态码（220\r\n / 250\r\n）应正常通过；多行响应码不一致与超 64 KiB 必须拒绝
  const bareSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], bareReplies: true });
  const mismatchSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], mismatchBanner: true });
  const bigSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], oversizedBanner: true });
  try {
    const bare = createSmtpBinding({ host: '127.0.0.1', port: bareSrv.port, tls: 'plain' });
    await bare.send({ from: 'a@example.test', to: 'b@example.test', subject: 'bare', text: 'ok', html: '<p>ok</p>' });
    assert.equal(bareSrv.sessions[0].mailFrom, '<a@example.test>');

    const mismatch = createSmtpBinding({ host: '127.0.0.1', port: mismatchSrv.port, tls: 'plain' });
    await assert.rejects(mismatch.send({ from: 'a@example.test', to: 'b@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), /Inconsistent SMTP/);

    const big = createSmtpBinding({ host: '127.0.0.1', port: bigSrv.port, tls: 'plain' });
    await assert.rejects(big.send({ from: 'a@example.test', to: 'b@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), /exceeded size limit/);
  } finally {
    await bareSrv.close();
    await mismatchSrv.close();
    await bigSrv.close();
  }

  // 3. DATA 已返回 250 后，即使 QUIT 卡死超过 totalMs，send() 也必须视为成功，避免重试发重信
  const quitStallSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], stallStage: 'quit' });
  try {
    const b = createSmtpBinding(
      { host: '127.0.0.1', port: quitStallSrv.port, tls: 'plain' },
      { timeouts: { connectMs: 500, commandMs: 120, dataMs: 500, totalMs: 150 } },
    );
    await b.send({ from: 'a@example.test', to: 'b@example.test', subject: 'quit-stall', text: 'ok', html: '<p>ok</p>' });
    assert.equal(quitStallSrv.sessions[0].mailFrom, '<a@example.test>');
  } finally {
    await quitStallSrv.close();
  }

  // 4. 含首尾空格/连续空格/Unicode 密码：535 绝不回传服务端自由文本，认证成功且超长密码走两步 AUTH PLAIN
  const spacedPass = '  密码   with   spaces  ';
  const spaceSrv = await startMockSmtp({
    implicitTls: true,
    authMechs: ['PLAIN'],
    expectUser: 'u@example.test',
    expectPass: spacedPass,
    echoPassOn535: true,
  });
  try {
    const ok = createSmtpBinding(
      { host: '127.0.0.1', port: spaceSrv.port, tls: 'implicit', user: 'u@example.test', pass: spacedPass },
      { tlsOptions: { ca: certPem } },
    );
    await ok.send({ from: 'u@example.test', to: 'to@example.test', subject: 'unicode-pass', text: 'ok', html: '<p>ok</p>' });
    assert.equal(spaceSrv.sessions[0].authPass, spacedPass);

    const wrongSpaced = '  wrong   secret   pass  ';
    const fail = createSmtpBinding(
      { host: '127.0.0.1', port: spaceSrv.port, tls: 'implicit', user: 'u@example.test', pass: wrongSpaced },
      { tlsOptions: { ca: certPem } },
    );
    await assert.rejects(fail.send({ from: 'u@example.test', to: 'to@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), (err) => {
      assert.match(err.message, /SMTP authentication failed \(535\)/);
      assert.ok(!err.message.includes('leaked:'), 'must not echo arbitrary server text');
      assert.ok(!err.message.includes('wrong'));
      return true;
    });
  } finally {
    await spaceSrv.close();
  }

  const longPass = 'L'.repeat(420);
  const longSrv = await startMockSmtp({
    implicitTls: true,
    authMechs: ['PLAIN'],
    expectUser: 'u@example.test',
    expectPass: longPass,
  });
  try {
    const longClient = createSmtpBinding(
      { host: '127.0.0.1', port: longSrv.port, tls: 'implicit', user: 'u@example.test', pass: longPass },
      { tlsOptions: { ca: certPem } },
    );
    await longClient.send({ from: 'u@example.test', to: 'to@example.test', subject: 'long-pass', text: 'ok', html: '<p>ok</p>' });
    assert.equal(longSrv.sessions[0].authTwoStep, true);
    assert.equal(longSrv.sessions[0].authPass, longPass);
  } finally {
    await longSrv.close();
  }

  // 5. TLS 握手阶段调用 close() 必须立刻中止，不等 connectMs
  const silentSockets = new Set();
  const silentTcp = netServer((s) => {
    silentSockets.add(s);
    s.on('close', () => silentSockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise((r) => silentTcp.listen(0, '127.0.0.1', r));
  try {
    const port = silentTcp.address().port;
    const binding = createSmtpBinding(
      { host: '127.0.0.1', port, tls: 'implicit' },
      { timeouts: { connectMs: 10_000, commandMs: 10_000, dataMs: 10_000, totalMs: 10_000 } },
    );
    const t0 = Date.now();
    const p = binding.send({ from: 'a@example.test', to: 'b@example.test', subject: 'abort', text: 't', html: '<p>h</p>' });
    setTimeout(() => binding.close(), 40);
    await assert.rejects(p);
    assert.ok(Date.now() - t0 < 1500, 'close() must abort in-flight handshake immediately');
  } finally {
    for (const s of silentSockets) s.destroy();
    await new Promise((r) => silentTcp.close(r));
  }

  // 6. 不支持的 EHLO AUTH 机制不回传服务端自由文本；原始字节超 64 KiB（无换行）立刻拒收；排队耗时计入总超时
  const oddAuthSrv = await startMockSmtp({
    implicitTls: true,
    authMechs: ['XOAUTH2', 'SERVER-MARKER-SECRET'],
    expectUser: 'u@example.test',
    expectPass: 'p',
  });
  try {
    const c = createSmtpBinding(
      { host: '127.0.0.1', port: oddAuthSrv.port, tls: 'implicit', user: 'u@example.test', pass: 'p' },
      { tlsOptions: { ca: certPem } },
    );
    await assert.rejects(c.send({ from: 'u@example.test', to: 'to@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), (err) => {
      assert.equal(err.message, 'SMTP server does not advertise PLAIN or LOGIN authentication');
      assert.ok(!err.message.includes('SERVER-MARKER-SECRET'));
      return true;
    });
  } finally {
    await oddAuthSrv.close();
  }

  const rawBigSockets = new Set();
  const rawBigSrv = netServer((s) => {
    rawBigSockets.add(s);
    s.on('close', () => rawBigSockets.delete(s));
    s.on('error', () => {});
    // 发送 65,539 原始字节且不含换行，必须按原始字节立刻拒收而不是等到超时
    s.write(Buffer.concat([Buffer.from('220 '), Buffer.alloc(65_535, 0xc3)]));
  });
  await new Promise((r) => rawBigSrv.listen(0, '127.0.0.1', r));
  try {
    const c = createSmtpBinding(
      { host: '127.0.0.1', port: rawBigSrv.address().port, tls: 'plain' },
      { timeouts: { connectMs: 1000, commandMs: 3000, dataMs: 3000, totalMs: 3000 } },
    );
    const t0 = Date.now();
    await assert.rejects(c.send({ from: 'a@example.test', to: 'b@example.test', subject: 'x', text: 't', html: '<p>h</p>' }), /exceeded size limit/);
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    for (const s of rawBigSockets) s.destroy();
    await new Promise((r) => rawBigSrv.close(r));
  }

  const slowQueueSrv = await startMockSmtp({ advertiseStartTls: false, authMechs: [], stallStage: 'data' });
  try {
    const c = createSmtpBinding(
      { host: '127.0.0.1', port: slowQueueSrv.port, tls: 'plain' },
      { timeouts: { connectMs: 500, commandMs: 500, dataMs: 180, totalMs: 220 } },
    );
    const t0 = Date.now();
    const p1 = c.send({ from: 'a@example.test', to: 'b@example.test', subject: '1', text: 't', html: '<p>h</p>' });
    const p2 = c.send({ from: 'a@example.test', to: 'b@example.test', subject: '2', text: 't', html: '<p>h</p>' });
    await assert.rejects(p1, /timed out/i);
    await assert.rejects(p2, /timed out/i);
    assert.ok(Date.now() - t0 < 600, 'queued send must count queue wait against totalMs');
  } finally {
    await slowQueueSrv.close();
  }
});
