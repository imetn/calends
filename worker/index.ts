import pkg from '../package.json' with { type: 'json' };
import { bundleChildrenError, prepareSubWrite, validSub } from '../shared/sub-write.ts';
import { isStrictReleaseVersion, isUpdateActive, type UpdateStatusResponse } from '../shared/update.ts';
import { isNewer } from '../shared/version.ts';
import {
  deleteCfUpdaterConfig,
  rollbackCfUpdate,
  saveCfUpdaterConfig,
  scheduledCfUpdate,
  setCfAutoUpdate,
  startCfUpdate,
  stepCfUpdate,
  viewCfUpdateStatus,
} from './cf-updater.ts';
import { validateAvatar, validatePeopleAvatars } from '../shared/avatar.ts';
import { isValidSiteUrl, normalizeBasePath, stripBase, siteUrl, withBase } from '../shared/base.ts';
import { isLocale, t } from '../shared/i18n.ts';
import { esc } from '../shared/format.ts';
import { addDays, todayIn } from '../shared/billing.ts';
import { bundleLinkError } from '../shared/bundle.ts';
import { perkError, resaleError } from '../shared/perks.ts';
import { meterLinkError } from '../shared/meters.ts';
import {
  DEFAULT_SETTINGS,
  type AppState,
  type Channel,
  type FxTable,
  type PaymentMethod,
  type Person,
  type Settings,
  type Subscription,
} from '../shared/types.ts';
import { mergePeople, personColor, refsFor, syncPerson } from '../shared/people.ts';
import { objectSchema, validateToolInput } from '../shared/tool-schema.ts';
import {
  applyFields,
  METHOD_FIELDS,
  checkSettings,
  deleteMethodData,
  deleteSubscriptionSettings,
  methodReferences,
  pruneSettingsRefs,
  validateMethod,
} from '../shared/ledger-edit.ts';
import {
  DEFAULT_MAX_SESSIONS,
  authStatus,
  changePassword,
  constantEqual,
  deletePasskey,
  isAuthed,
  listPasskeys,
  listSessions,
  login,
  logout,
  logoutOthers,
  passkeyLoginOptions,
  passkeyLoginVerify,
  passkeyRegisterOptions,
  passkeyRegisterVerify,
  pruneSessions,
  randomToken,
  renamePasskey,
  renameSession,
  revokeSession,
  sameOrigin,
  setup,
} from './auth.ts';
import { maskForPublic } from '../shared/mask.ts';
import type { Env } from './env.ts';
import { backfill, fxStatus, refreshFx } from './fx.ts';
import { buildIcs } from './ics.ts';
import { buildDaily, buildMonthly, runScheduled, sendDigest, type Digest } from './notify.ts';
import { renderEmail } from './email.ts';
import {
  getFx,
  getKv,
  getPeople,
  getRev,
  mutate,
  getSettings,
  loadState,
  loadMethods,
  loadSubs,
  loadSubsWithRev,
  putKv,
  replaceAll,
  RevConflictError,
  saveLedgerEdit,
  saveSettingsWithSubs,
  upsert,
  writePeople,
} from './store.ts';
import type { Revision } from './store.ts';
import { mergePrefs, type Prefs } from '../shared/prefs.ts';
import { cleanCategories, renameInSubs } from '../shared/categories.ts';
import { createToken, listTokens, mcp, revokeToken } from './ai/mcp.ts';
import { liftMethodCascade } from '../shared/ledger-kernel.ts';
import { unboundMethodsBetween, contentHash, parseCapabilities, parseRejectReason, SERVER_CAPABILITIES } from '../shared/sync-check.ts';
import {
  hasUnsupportedFields,
  liftWrite,
  ledgerHasUnsupportedFields,
  liftMergeWrite,
  inspectLedgerRequirements,
  checkWholeLedgerCapability,
} from '../shared/sync-projection.ts';
import { BatchStore, batchReadStmts } from './sync-store.ts';
import { privateSettingsArg, SyncExec, type SyncOp } from './sync-ops.ts';
import { syncEnabled } from './sync-mode.ts';
import { syncHandler } from './sync.ts';
import { dockerLiveHub, type LiveNotifyOptions } from './live.ts';
import type { LiveCapability, LiveHead } from '../shared/live-protocol.ts';
import { authenticateSync, createSyncToken, listSyncTokens, revokeSyncToken, syncTokenView } from './sync-auth.ts';
import { createPairCode, PairError, pairStatus, redeemPairCode } from './sync-pair.ts';
import {
  authorizationServerMetadata,
  authorizeDecide,
  authorizeInspect,
  listOAuthGrants,
  protectedResourceMetadata,
  registerClient,
  revokeEndpoint,
  revokeOAuthGrant,
  sweepOAuth,
  tokenEndpoint,
} from './oauth.ts';
import { proxyImage } from './img.ts';
import { TOOLS, toolTitle } from './ai/mcp-tools.ts';
import { appStorePlans, searchAppStore } from './appstore.ts';
import { exportAll, parseBackup, restoreAll } from './backup.ts';
import {
  backupBeforeReplace,
  removeAutoBackup,
  runAutoBackup,
  saveAutoBackup,
  scheduledAutoBackup,
  viewAutoBackup,
  type AutoBackupInput,
} from './autobackup.ts';
import { countServer, countUsage, reportTelemetry, saveTelemetry, viewTelemetry } from './telemetry.ts';
import { cleanCounts } from '../shared/telemetry.ts';
import { apply, applyErrorStatus, chat, clearChats, deleteChat, listChats, saveChat, saveConfig, testConfig, viewConfig } from './ai/assistant.ts';
import { PRIMARY_SKILL_URI, renderStandaloneSkillMd } from './ai/mcp-skills.ts';
import { requestLocale, settingsLocale, applyLocale, withLocaleScope } from './i18n.ts';
import { WriteConflict, withWriteGuard } from './write-guard.ts';
import { ensureMigrated } from './migrate.ts';
import { HttpError, readJson } from './http.ts';
import { applyHtmlSecurityHeaders } from './security-headers.ts';
import { isPluginPath, pluginPreAuth, pluginRoutes } from './plugins/routes.ts';
import { isEntityConflict, pluginsDormant, prepareEntityWrites, sweepPluginOrphans } from './plugins/store.ts';
import { flushPluginOutbox, scheduledPluginEvents } from './plugins/outbox.ts';
import { checkPluginUpdates } from './plugins/github.ts';
import {
  backupWithFiles,
  decodedFileHeader,
  deleteFile,
  downloadByTicket,
  fileQuota,
  filesEnabled,
  listFilesStmt,
  patchFile,
  putBlob,
  readFile,
  rowsToFiles,
  saveFilePages,
  sweepFiles,
  uploadByTicket,
  uploadFile,
  uploadBundledReceipt,
  uploadThumb,
  zipFiles,
  type FileRow,
} from './files.ts';

const json = (data: unknown, status = 200, rev?: number | Revision) =>
  Response.json(data, {
    status,
    headers: {
      'cache-control': 'no-store',
      ...(rev === undefined ? {} : { 'x-calends-rev': String(typeof rev === 'number' ? rev : rev.rev) }),
      ...(typeof rev === 'object' && !rev.refresh ? { 'x-calends-rev-from': String(rev.from) } : {}),
    },
  });
const bad = (msg: string, status = 400) => json({ error: msg }, status);

function mailStatus(env: Env) {
  return env.EMAIL && env.MAIL_FROM
    ? { status: 'configured' as const, via: env.EMAIL.kind ?? ('cloudflare' as const), from: env.MAIL_FROM }
    : env.EMAIL_ERROR
      ? { status: 'invalid' as const, error: env.EMAIL_ERROR }
      : { status: 'unconfigured' as const };
}

/** 批量导入时第一条不合格的订阅 */
function invalidIn(subs: Subscription[], all: readonly Subscription[] = subs): string | undefined {
  for (const s of subs) {
    const err = validSub(s, all);
    if (err) return t('server.invalidItem', { name: s?.name ?? '?', error: err });
  }
  return undefined;
}

/** 名册里的一个人：只收认识的字段，去掉多余空白 */
function cleanPerson(raw: Partial<Person>, id: string): Person | undefined {
  const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
  if (!name) return undefined;
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const contact = s(raw.contact);
  return {
    id,
    name,
    contactVia: contact ? s(raw.contactVia) : undefined,
    contact,
    note: s(raw.note),
    avatar: validateAvatar(raw.avatar),
    color: personColor(raw.color),
    createdAt: s(raw.createdAt) ?? new Date().toISOString(),
  };
}

const methodPatchSchema = objectSchema(
  Object.fromEntries(
    [
      'order',
      'name',
      'color',
      'region',
      'notes',
      'lowRunwayDays',
      'cashback',
      'brand',
      'logo',
      'logoWide',
      'bank',
      'network',
      'phone',
      'url',
      'last4',
      'balanceExpires',
      'fallbackMethodId',
      'fee',
      'points',
    ].map((field) => [field, METHOD_FIELDS.properties![field]]),
  ),
);

/**
 * 写入一张支付方式前的校验：与 MCP update_payment_method 同一个 validateMethod（名称、币种要有汇率）。
 * 只拦本次新引入的币种：已存记录的原币种即使汇率表里没有了也放行，免得旧卡改个备注都存不了。
 */
function methodError(fx: FxTable, methods: PaymentMethod[], previous: PaymentMethod | undefined, pm: PaymentMethod): string | undefined {
  if (!pm || typeof pm !== 'object' || typeof pm.id !== 'string' || !pm.id) return t('server.invalidMethod');
  try {
    validateMethod({ methods, fx: previous && previous.currency === pm.currency ? { ...fx, rates: { ...fx.rates, [pm.currency]: 1 } } : fx }, pm);
  } catch (e) {
    return e instanceof Error ? e.message : t('server.invalidMethod');
  }
  return undefined;
}

async function withRevRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RevConflictError && attempt < 4) continue;
      throw e;
    }
  }
  throw new RevConflictError();
}

/**
 * 实时提醒只在 Docker / Node 自部署上提供（进程内 LiveHub，SSE）：Cloudflare Workers 没有跨请求的进程内存，
 * hello 不声明 live、/api/sync/v1/live 回 404，App 照常轮询。RUNTIME 不设即 Cloudflare。
 */
const nodeLive = (env: Env) => !!env.RUNTIME && env.RUNTIME !== 'cloudflare';
const LIVE_SSE: LiveCapability = { v: 1, transport: 'sse', path: '/api/sync/v1/live' };
/** POST /api/sync/v1/sync 成功后记下发起方，写后检查不再提醒它（见 fetch） */
const liveNotes = new WeakMap<Request, LiveNotifyOptions>();

const syncFilesPath = '/api/sync/v1/files';

async function syncFiles(req: Request, env: Env, suffix: string): Promise<Response> {
  const method = req.method;
  const query = new URL(req.url).searchParams;
  let allow: string;
  if (suffix === '') {
    if (method === 'GET') {
      const files = rowsToFiles((await listFilesStmt(env).all<FileRow>()).results, true);
      return json({ storage: filesEnabled(env), files, quota: await fileQuota(env, files.length) });
    }
    if (method === 'POST') {
      for (const [key, header] of Object.entries({ sub: 'x-file-sub-id', kind: 'x-file-kind', date: 'x-file-date', receipt: 'x-file-receipt-id' })) {
        if (req.headers.has(header)) query.set(key, decodedFileHeader(req, header));
      }
      const file = await uploadFile(req, env, query, true);
      return json({ file, quota: await fileQuota(env) }, 201);
    }
    allow = 'GET, POST';
  } else {
    const match = /^\/([\w-]+)(\/content)?$/.exec(suffix);
    if (!match) return bad('not_found', 404);
    const [, id, content] = match;
    if (content) {
      if (method === 'GET') return readFile(env, id, { download: query.get('download') === '1', thumb: query.get('thumb') === '1' });
      allow = 'GET';
    } else {
      if (method === 'PATCH') return json({ file: await patchFile(req, env, id, true) });
      if (method === 'DELETE') {
        await deleteFile(env, id);
        return json({ deleted: true, quota: await fileQuota(env) });
      }
      allow = 'PATCH, DELETE';
    }
  }
  return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { allow, 'cache-control': 'no-store' } });
}

async function api(req: Request, env: Env, path: string, configuredSiteUrl?: string): Promise<Response> {
  const method = req.method;
  // 实时提醒（docs/sync-api.md「Live updates」）：同步令牌鉴权的 SSE，只发「有变化」，数据仍走 POST sync
  if (path === '/api/sync/v1/live' && nodeLive(env)) {
    if (method !== 'GET') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET' } });
    const identity = await authenticateSync(req, env);
    if (!identity) return Response.json({ error: 'invalid_token', code: 'invalid_token' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    const installId = new URL(req.url).searchParams.get('installId');
    if (installId !== null && (!installId || installId.length > 200)) return json({ error: 'invalid_request', code: 'invalid_request' }, 400);
    // 休眠时 readHead 为 null，subscribe 回 409 sync_disabled
    return dockerLiveHub.subscribe(req, env, { ...(identity.sub ? { tokenId: identity.sub } : {}), ...(installId ? { installId } : {}), signal: req.signal });
  }
  // App 同步（docs/sync-api.md）：只认同步令牌（Bearer），不认 MCP 令牌与网页 Cookie，所以不经过同源检查
  // 扫码配对兑换（sync-pair.ts）：App 凭一次性配对码换同步令牌，无需登录；码本身是凭据，5 分钟过期、只能用一次
  if (path === '/api/sync/v1/pair/redeem') {
    if (method !== 'POST') return json({ error: 'method_not_allowed', code: 'method_not_allowed' }, 405);
    const b = await req.json().catch(() => null);
    if (!b || typeof b !== 'object' || typeof (b as { code?: unknown }).code !== 'string')
      return json({ error: 'invalid_request', code: 'invalid_request' }, 400);
    const { code, name } = b as { code: string; name?: unknown };
    try {
      return json(await redeemPairCode(env, code, typeof name === 'string' ? name : ''));
    } catch (e) {
      if (e instanceof PairError) return json({ error: e.code, code: e.code }, e.status);
      throw e;
    }
  }
  if (path === syncFilesPath || path.startsWith(syncFilesPath + '/')) {
    if (!(await authenticateSync(req, env))) {
      return Response.json(
        { error: 'invalid_token', code: 'invalid_token' },
        { status: 401, headers: { 'www-authenticate': 'Bearer', 'cache-control': 'no-store' } },
      );
    }
    try {
      return await syncFiles(req, env, path.slice(syncFilesPath.length));
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return json({ error: e.code ?? (e.status === 404 ? 'not_found' : 'invalid_request'), message: e.message }, e.status);
    }
  }
  // App 用同步令牌直接用这台服务器配好的 AI 助手：请求体与流格式同 /api/assistant/chat、/apply
  const syncAi = path.match(/^\/api\/sync\/v1\/assistant\/(chat|apply)$/);
  if (syncAi) {
    if (method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
    if (!(await authenticateSync(req, env)))
      return Response.json({ error: 'invalid_token', code: 'invalid_token' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    if (syncAi[1] === 'chat') {
      const body = (await readJson(req)) as Parameters<typeof chat>[1];
      await countServer(env, 'assistant.messages');
      return chat(env, body, req.signal);
    }
    const body = (await readJson(req)) as Parameters<typeof apply>[1];
    // 与同步意图同一边界：同步令牌不能借助手改服务器私有设置（公开页、通知渠道、偏好）
    if (body?.tool === 'update_settings') {
      const denied = privateSettingsArg(body.args ?? {});
      if (denied) return bad(denied);
    }
    try {
      return await withWriteGuard(env, async () => {
        const result = await apply(env, body);
        // A missing revision after commit must not turn a saved change into a retryable error.
        return json(result, 200, await getRev(env).catch(() => undefined));
      });
    } catch (e) {
      if (e instanceof WriteConflict) return json({ error: e.message, code: e.code }, 409);
      return bad(e instanceof Error ? e.message : String(e), applyErrorStatus(e));
    }
  }
  const sync = path.match(/^\/api\/sync\/v1\/([a-z]+)$/);
  if (sync) {
    const identity = (await authenticateSync(req, env)) ?? null;
    const live = nodeLive(env);
    // 有订阅时才多留一份请求体，用来取发起同步的 installId
    const probe = live && dockerLiveHub.size && sync[1] === 'sync' && method === 'POST' && identity ? req.clone() : null;
    const res = await syncHandler(req, env, sync[1], identity, live ? { live: LIVE_SSE } : {});
    if (probe && res.ok) {
      const [sent, got] = await Promise.all([
        probe.json().catch(() => null),
        res
          .clone()
          .json()
          .catch(() => null),
      ]);
      const installId = (sent as { installId?: unknown } | null)?.installId;
      const r = got as { cookie?: LiveHead; more?: boolean; gone?: unknown } | null;
      // 分页也传本页实际拿到的 cookie 作为 upTo：若后续页失败，服务端 head 超出本页 cookie 时不会误跳过发起方
      if (typeof installId === 'string' && r?.cookie && !r.gone) liveNotes.set(req, { excludeInstallId: installId, upTo: r.cookie });
    }
    // 已鉴权的 hello 附上运行方式（App 据此显示 Cloudflare / Docker / 脚本安装）与 AI 助手是否可用；不含 Key
    if (sync[1] === 'hello' && method === 'GET' && identity && res.ok) {
      const base = (await res.json()) as Record<string, unknown>;
      const ai = await viewConfig(env);
      return Response.json(
        { ...base, runtime: env.RUNTIME ?? 'cloudflare', assistant: { configured: ai.configured, provider: ai.provider, model: ai.model } },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    return res;
  }
  if (path === '/api/login' && method === 'POST') return login(req, env);
  if (path === '/api/logout' && method === 'POST') return logout(req, env);
  // 登录前可用：状态、首次设置、Passkey 登录
  if (path === '/api/auth/status' && method === 'GET') return authStatus(env);
  // 本地开发免登录：DEV_BYPASS_AUTH 只写在 .dev.vars（不随部署上传）。
  // wrangler dev 会把请求 URL 改写成线上路由域名，所以这里无法按 localhost 判断。
  const dev = env.DEV_BYPASS_AUTH === '1';
  if (method === 'POST' && path.startsWith('/api/auth/') && !dev && !sameOrigin(req, configuredSiteUrl)) return bad('forbidden', 403);
  if (path === '/api/auth/setup' && method === 'POST') return setup(req, env);
  if (path === '/api/auth/passkey/login/options' && method === 'POST') return passkeyLoginOptions(req, env);
  if (path === '/api/auth/passkey/login' && method === 'POST') return passkeyLoginVerify(req, env);

  // MCP 发出的文件链接：令牌本身就是授权（随机、只存哈希、15 分钟过期，上传链接用一次即作废）
  const ticket = path.match(/^\/api\/files\/(in|out)\/([\w-]{20,})$/);
  if (ticket) {
    if (ticket[1] === 'in' && (method === 'PUT' || method === 'POST')) return json(await uploadByTicket(req, env, ticket[2]), 201);
    if (ticket[1] === 'out' && method === 'GET') return downloadByTicket(env, ticket[2]);
    return bad('not found', 404);
  }

  const authed = dev || (await isAuthed(req, env));
  if (path === '/api/public' && method === 'GET') {
    // 先看是否公开；公开时也只读加载（旧数据的转换只在内存里做），未登录访客的请求从不写库
    if (!(await getSettings(env)).publicView && !dev) return bad(t('server.notPublic'), 404);
    return json(maskForPublic(await loadState(env, false)));
  }
  // 插件：计算沙箱引导页与公开页插件快照在登录前可用（都不含私有数据），其余插件接口照常要登录
  if (isPluginPath(path)) {
    const pre = await pluginPreAuth(req, env, path, dev);
    if (pre) return pre;
  }
  if (!authed) return bad('unauthorized', 401);
  if (path === '/api/rev' && method === 'GET') return json({ rev: await getRev(env) });
  if (path === '/api/state' && method === 'GET') return json(await loadState(env));
  if (method !== 'GET' && !dev && !sameOrigin(req, configuredSiteUrl)) return bad('forbidden', 403);
  // The provider call must run once. saveFxChanges retries only the local write.
  const pluginFx = method === 'POST' && /^\/api\/plugins\/[^/]+\/fx\/sync$/.test(path);
  if (method === 'GET' || UNGUARDED.has(path) || pluginFx) return routes(req, env, path);
  // 读改写守卫（write-guard.ts）：别处抢先写入时整段重读重算一次，仍冲突返回 409
  const spare = req.clone() as Request;
  try {
    return await withWriteGuard(env, (attempt) => routes(attempt ? spare : req, env, path));
  } catch (e) {
    if (e instanceof WriteConflict) return json({ error: e.message, code: e.code }, 409);
    throw e;
  }
}

/** 不进守卫的写：整本恢复（本就整体覆盖）、聊天流、汇率补齐与刷新（同日期服务器胜）、测试提醒 */
const UNGUARDED = new Set(['/api/backup', '/api/assistant/chat', '/api/fx/refresh', '/api/fx/backfill', '/api/notify/test']);

/**
 * 编辑页插件分区随订阅一起保存：请求体可带 pluginEntities（缺省 = 扩展数据保持不变，绝不清空）。
 * 先按插件声明的 Schema 校验，不合格返回 400 且订阅也不保存；通过时得到与订阅同事务提交的行级乐观锁语句。
 */
async function pluginEntityStmts(env: Env, subId: string, raw: unknown): Promise<D1PreparedStatement[] | Response | undefined> {
  if (raw === undefined || raw === null) return undefined;
  const r = await prepareEntityWrites(env, 'subscription', subId, raw);
  if (!r.ok) return json({ error: t('server.pluginInvalid'), code: 'invalid_plugin_data', fieldErrors: r.fieldErrors }, 400);
  return r.stmts;
}

/** 订阅写入里的插件扩展数据冲突（别处先改了同一条扩展数据）：回 409，订阅与扩展数据都没写入 */
async function withEntityConflict(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (isEntityConflict(e)) return json({ error: t('server.writeConflict'), code: 'write_conflict' }, 409);
    throw e;
  }
}

const webProjection = { view: 'ledger.v1', capabilities: SERVER_CAPABILITIES } as const;
const lossy = () => json({ error: 'ledger_requires_newer_client', code: 'invalid', reason: 'lossy_write' }, 400);

async function routes(req: Request, env: Env, path: string): Promise<Response> {
  const method = req.method;
  if (isPluginPath(path)) return pluginRoutes(req, env, path);

  // 图片中转：供导出画布同源加载，以及粘贴在线图标时由后端拉取一次后转存本地
  if (path === '/api/img' && method === 'GET') {
    return proxyImage(new URL(req.url).searchParams.get('u') ?? '', { signal: req.signal });
  }
  // 文件中心：内容经登录会话读写；公开页拿不到，MCP 只能经上方的限时文件链接或文件工具
  if (path === '/api/files' && method === 'POST') return json(await uploadFile(req, env), 201);
  // 打包收款一图多绑：同一份凭证挂到多笔收款（插件页经宿主原生选图弹窗触发，插件碰不到文件字节）
  if (path === '/api/files/bundle-receipt' && method === 'POST') return json(await uploadBundledReceipt(req, env), 201);
  if (path === '/api/files/zip' && method === 'GET') {
    const ids = (new URL(req.url).searchParams.get('ids') ?? '').split(',').filter(Boolean);
    return zipFiles(env, ids);
  }
  const blob = path.match(/^\/api\/files\/blob\/([a-f0-9]{64})$/);
  if (blob && method === 'PUT') return json(await putBlob(req, env, blob[1]));
  const fm = path.match(/^\/api\/files\/([\w-]+)(?:\/(thumb|pages))?$/);
  if (fm) {
    const [, fileId, sub] = fm;
    if (method === 'GET' && sub !== 'pages')
      return readFile(env, fileId, { thumb: sub === 'thumb', download: new URL(req.url).searchParams.get('download') === '1' });
    if (sub === 'thumb' && method === 'POST') return json(await uploadThumb(req, env, fileId));
    if (sub === 'pages' && method === 'POST') return json(await saveFilePages(req, env, fileId));
    if (!sub && method === 'PATCH') return json(await patchFile(req, env, fileId));
    if (!sub && method === 'DELETE') return (await deleteFile(env, fileId), json({ ok: true }));
  }
  // 已登录：运行方式与服务端版本，设置页据此给出升级方法或启用应用内更新
  const runtime = env.RUNTIME ?? 'cloudflare';
  const version = env.APP_VERSION || pkg.version;
  if (path === '/api/runtime' && method === 'GET') return json({ runtime, version });
  if (path === '/api/update' && method === 'GET') {
    const basePath = normalizeBasePath(env.BASE_PATH);
    if (basePath) {
      const res: UpdateStatusResponse = { supported: false, runtime, version, autoUpdate: false, state: null, reason: 'base_path_unsupported' };
      return json(res);
    }
    if (runtime === 'cloudflare') {
      return json(await viewCfUpdateStatus(env, version));
    }
    if (!env.UPDATER) {
      const res: UpdateStatusResponse = {
        supported: false,
        runtime,
        version,
        autoUpdate: false,
        state: null,
        reason: runtime === 'installer' ? 'updater_not_installed' : 'unsupported_runtime',
      };
      return json(res);
    }
    const { autoUpdate, state } = env.UPDATER.read();
    const res: UpdateStatusResponse = { supported: true, runtime, version, autoUpdate, state };
    return json(res);
  }
  if (path === '/api/update/cf-config' && method === 'PUT') {
    if (runtime !== 'cloudflare' || normalizeBasePath(env.BASE_PATH)) return bad('cloudflare updater is not available', 400);
    const body = await readJson<unknown>(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('invalid request body', 400);
    const saved = await saveCfUpdaterConfig(env, body as { accountId?: unknown; scriptName?: unknown; token?: unknown; autoUpdate?: unknown });
    if (!saved.ok) return bad(saved.error, saved.status);
    return json(await viewCfUpdateStatus(env, version));
  }
  if (path === '/api/update/cf-config' && method === 'DELETE') {
    if (runtime !== 'cloudflare') return bad('cloudflare updater is not available', 400);
    await deleteCfUpdaterConfig(env);
    return json(await viewCfUpdateStatus(env, version));
  }
  if (path === '/api/update/start' && method === 'POST') {
    if (normalizeBasePath(env.BASE_PATH)) return bad('in-app update is not available', 400);
    const body = await readJson<unknown>(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('invalid targetVersion', 400);
    const targetVersion = (body as { targetVersion?: unknown }).targetVersion;
    if (!isStrictReleaseVersion(targetVersion)) return bad('invalid targetVersion', 400);
    if (!isNewer(targetVersion, version)) return bad('targetVersion must be newer than current version', 400);
    if (runtime === 'cloudflare') {
      const started = await startCfUpdate(env, { targetVersion, currentVersion: version, trigger: 'manual' });
      if (!started.ok) return json({ error: started.error, state: started.state }, started.status);
      return json(started, 202);
    }
    if (!env.UPDATER) return bad('in-app update is not available', 400);
    const current = env.UPDATER.read();
    if (isUpdateActive(current.state?.phase)) return json({ error: 'update already in progress', state: current.state }, 409);
    const started = env.UPDATER.requestUpgrade(targetVersion);
    return json({ ok: true, ...started }, 202);
  }
  if (path === '/api/update/step' && method === 'POST') {
    if (runtime !== 'cloudflare' || normalizeBasePath(env.BASE_PATH)) return bad('cloudflare updater is not available', 400);
    const stepped = await stepCfUpdate(env);
    if (!stepped.ok) return json({ error: stepped.error, state: stepped.state }, stepped.status);
    return json(stepped);
  }
  if (path === '/api/update/rollback' && method === 'POST') {
    if (runtime !== 'cloudflare' || normalizeBasePath(env.BASE_PATH)) return bad('cloudflare updater is not available', 400);
    const rolled = await rollbackCfUpdate(env, version);
    if (!rolled.ok) return bad(rolled.error, rolled.status);
    return json(rolled);
  }
  if (path === '/api/update/policy' && method === 'POST') {
    if (normalizeBasePath(env.BASE_PATH)) return bad('in-app update is not available', 400);
    const body = await readJson<unknown>(req);
    const autoUpdateVal = body && typeof body === 'object' && !Array.isArray(body) ? (body as { autoUpdate?: unknown }).autoUpdate : undefined;
    if (typeof autoUpdateVal !== 'boolean') return bad('invalid autoUpdate', 400);
    if (runtime === 'cloudflare') {
      try {
        const autoUpdate = await setCfAutoUpdate(env, autoUpdateVal);
        return json({ ok: true, autoUpdate });
      } catch (e) {
        return bad(e instanceof Error ? e.message : 'cloudflare updater is not configured', 400);
      }
    }
    if (!env.UPDATER) return bad('in-app update is not available', 400);
    try {
      const autoUpdate = await env.UPDATER.setAutoUpdate(autoUpdateVal);
      return json({ ok: true, autoUpdate });
    } catch (e) {
      return bad(e instanceof Error ? e.message : 'failed to persist auto-update policy', 504);
    }
  }
  // 已登录：账号安全
  if (path === '/api/auth/security' && method === 'GET') return json({ passkeys: await listPasskeys(env), sessions: await listSessions(req, env) });
  const sess = path.match(/^\/api\/auth\/sessions\/(\w+)$/);
  if (sess && method === 'DELETE') return revokeSession(req, env, sess[1]);
  if (sess && method === 'PATCH') return renameSession(req, env, sess[1]);
  if (path === '/api/auth/password' && method === 'POST') return changePassword(req, env);
  if (path === '/api/auth/logout-others' && method === 'POST') return logoutOthers(req, env);
  if (path === '/api/auth/passkey/register/options' && method === 'POST') return passkeyRegisterOptions(req, env);
  if (path === '/api/auth/passkey/register' && method === 'POST') return passkeyRegisterVerify(req, env);
  const pk = path.match(/^\/api\/auth\/passkey\/([\w-]+)$/);
  if (pk && method === 'PATCH') return renamePasskey(req, env, pk[1]);
  if (pk && method === 'DELETE') {
    await deletePasskey(env, pk[1]);
    return json({ ok: true });
  }
  // MCP 令牌管理（后台「AI」页）：明文只在新建时返回一次
  if (path === '/api/mcp/tools' && method === 'GET')
    return json(TOOLS.map((x) => ({ name: x.name, title: toolTitle(x.name), description: x.description, write: !!x.write })));
  if (path === '/api/mcp/skill' && method === 'GET') return json({ uri: PRIMARY_SKILL_URI, content: renderStandaloneSkillMd() });
  if (path === '/api/mcp/tokens' && method === 'GET') return json((await listTokens(env)).map(({ hash: _h, ...rest }) => rest));
  if (path === '/api/mcp/tokens' && method === 'POST') {
    const b = (await readJson(req)) as { name?: string; scope?: string };
    const { token, item } = await createToken(env, b.name ?? '', b.scope === 'read' ? 'read' : 'write');
    const { hash: _h, ...rest } = item;
    return json({ token, item: rest });
  }
  const tm = path.match(/^\/api\/mcp\/tokens\/([\w-]+)$/);
  if (tm && method === 'DELETE') {
    await revokeToken(env, tm[1]);
    return json({ ok: true });
  }
  // 同步令牌管理：明文只在新建时返回一次。仅设置页需要部署者的展示偏好，不写入账本或用户偏好。
  if (path === '/api/sync/tokens' && method === 'GET') {
    const settings = new URL(req.url).searchParams.get('view') === 'settings';
    const tokens = (await listSyncTokens(env)).map((item) => syncTokenView(item, settings));
    if (!settings) return json(tokens);
    const appPromo = !['0', 'false', 'off'].includes(
      String(env.CALENDS_APP_PROMO ?? '')
        .trim()
        .toLowerCase(),
    );
    return json({ tokens, appPromo });
  }
  if (path === '/api/sync/tokens' && method === 'POST') {
    const b = (await readJson(req)) as { name?: string };
    const { token, item } = await createSyncToken(env, String(b.name ?? ''));
    const { hash: _h, ...rest } = item;
    return json({ token, item: rest });
  }
  // 扫码配对：生成一次性配对码（覆盖旧码），二维码由网页本地生成
  if (path === '/api/sync/pair' && method === 'POST') return json(await createPairCode(env));
  // 网页凭配对码查兑换结果（码不放进 URL）
  if (path === '/api/sync/pair/status' && method === 'POST') {
    const b = (await readJson(req)) as { code?: unknown };
    if (typeof b?.code !== 'string') return bad('invalid_request');
    return json(await pairStatus(env, b.code));
  }
  const st = path.match(/^\/api\/sync\/tokens\/([\w-]+)$/);
  if (st && method === 'DELETE') {
    await revokeSyncToken(env, st[1]);
    // 已建立的实时连接也随之断开；吊销最后一个令牌停用同步时，写后检查再让其余连接 bye sync_disabled
    if (nodeLive(env)) dockerLiveHub.closeByToken(st[1], 'revoked');
    return json({ ok: true });
  }
  // OAuth 2.1 授权确认与已授权连接管理（需已登录会话；POST/DELETE 走同源校验）
  if (path === '/api/oauth/authorize' && method === 'GET') return authorizeInspect(req, env);
  if (path === '/api/oauth/authorize' && method === 'POST') return authorizeDecide(req, env);
  if (path === '/api/oauth/grants' && method === 'GET') return json(await listOAuthGrants(env));
  const og = path.match(/^\/api\/oauth\/grants\/([\w-]+)$/);
  if (og && method === 'DELETE') {
    await revokeOAuthGrant(env, og[1]);
    return json({ ok: true });
  }
  if (path === '/api/subscriptions/batch' && method === 'POST') {
    const body = (await readJson(req)) as {
      subscriptions?: Subscription[];
      pluginEntities?: unknown;
      pluginTarget?: unknown;
      expectedRev?: number;
      expectedDay?: string;
    } | null;
    const records = body?.subscriptions;
    if (
      !Array.isArray(records) ||
      !records.length ||
      records.some((s) => typeof s?.id !== 'string' || !/^[\w-]+$/.test(s.id)) ||
      new Set(records.map((s) => s.id)).size !== records.length
    )
      return bad(t('mcp.error.invalidInput', { field: 'subscriptions' }));
    return withRevRetry(async () => {
      const { subscriptions, rev: expectedRev } = await loadSubsWithRev(env);
      const [methods, fx, settings] = await Promise.all([loadMethods(env), getFx(env), getSettings(env)]);
      const today = todayIn(settings.timezone);
      // 预览冻结的是用户确认前的快照。重试也要核对，不能把旧草稿升级到新版本。
      if ((body?.expectedRev !== undefined && body.expectedRev !== expectedRev) || (body?.expectedDay !== undefined && body.expectedDay !== today))
        return json({ error: t('server.conflict'), code: 'write_conflict' }, 409);
      const preparedList: Subscription[] = [];
      let workingSubs = subscriptions;
      for (const raw of records) {
        const shapeError = perkError(raw) ?? resaleError(raw);
        if (shapeError) return bad(shapeError);
        const previous = workingSubs.find((s) => s.id === raw.id);
        const prepared = prepareSubWrite(previous, raw, today, { subscriptions: workingSubs, methods, fx });
        if (prepared.error !== undefined) return bad(prepared.error);
        const lifted = liftWrite('sub/' + raw.id, previous, prepared.sub, webProjection);
        if (!lifted.ok) return lossy();
        const sub = lifted.doc as Subscription;
        preparedList.push(sub);
        workingSubs = [...workingSubs.filter((s) => s.id !== raw.id), sub];
      }
      const error = meterLinkError(subscriptions, workingSubs) ?? bundleLinkError(subscriptions, workingSubs);
      if (error) return bad(error);
      // 插件分区的数据挂在其中一条（pluginTarget）上，与整批订阅同事务提交
      let extra: D1PreparedStatement[] | undefined;
      if (body?.pluginEntities != null) {
        const target = typeof body.pluginTarget === 'string' && records.some((s) => s.id === body.pluginTarget) ? body.pluginTarget : undefined;
        if (!target) return bad(t('mcp.error.invalidInput', { field: 'pluginTarget' }));
        const r = await pluginEntityStmts(env, target, body.pluginEntities);
        if (r instanceof Response) return r;
        extra = r;
      }
      return withEntityConflict(async () => {
        const rev = await saveLedgerEdit(env, { subscriptions: preparedList }, [], [], expectedRev, extra);
        return json({ subscriptions: preparedList }, 200, rev);
      });
    });
  }
  let m = path.match(/^\/api\/subscriptions\/([\w-]+)$/);
  if (m) {
    if (method === 'PUT') {
      const raw = (await readJson(req)) as Subscription & { pluginEntities?: unknown };
      if (raw.id !== m[1]) return bad(t('server.idMismatch'));
      // 插件扩展数据不进订阅记录：先取出来，订阅本身的 JSON 与原来完全一样
      const pluginEntities = raw.pluginEntities;
      delete raw.pluginEntities;
      // 可选 If-Match：网页编辑所依据的那条记录的 updatedAt（"-" = 当时没有）。记录已被别处改过或删掉时 409，不拿旧快照覆盖
      const ifMatch = req.headers.get('if-match');
      return withRevRetry(async () => {
        const { rev: expectedRev, subscriptions } = await loadSubsWithRev(env);
        const previous = subscriptions.find((x) => x.id === raw.id);
        if (ifMatch !== null) {
          const base = ifMatch.replace(/^(W\/)?"|"$/g, '');
          if (!previous || (previous.updatedAt ?? '-') !== base) return json({ error: t('server.writeConflict'), code: 'write_conflict' }, 409);
        }
        const today = todayIn((await getSettings(env)).timezone);
        const prepared = prepareSubWrite(previous, raw, today, { subscriptions, methods: await loadMethods(env), fx: await getFx(env) });
        if (prepared.error !== undefined) return bad(prepared.error);
        const lifted = liftWrite('sub/' + raw.id, previous, prepared.sub, webProjection);
        if (!lifted.ok) return lossy();
        const sub = lifted.doc as Subscription;
        const extra = await pluginEntityStmts(env, sub.id, pluginEntities);
        if (extra instanceof Response) return extra;
        return withEntityConflict(async () => {
          const rev = await upsert(env, 'subscriptions', sub.id, sub, expectedRev, extra);
          return json(sub, 200, rev);
        });
      });
    }
    if (method === 'DELETE') {
      const targetId = m[1];
      return withRevRetry(async () => {
        const { rev: expectedRev, subscriptions } = await loadSubsWithRev(env);
        const target = subscriptions.find((x) => x.id === targetId);
        if (target && !liftWrite('sub/' + targetId, target, null, webProjection).ok) return lossy();
        const remaining = subscriptions.filter((x) => x.id !== targetId);
        const linkError = meterLinkError(subscriptions, remaining) ?? bundleLinkError(subscriptions, remaining);
        if (linkError) return bad(linkError);
        // 与 MCP delete_subscription 相同：同一事务里把它从公开页隐藏列表去掉，不留悬空 id
        const settings = deleteSubscriptionSettings(await getSettings(env), targetId);
        const rev = await saveLedgerEdit(env, { settings }, [], [targetId], expectedRev);
        return json({ ok: true, settings }, 200, rev);
      });
    }
  }
  // 人：保存时把称呼、联系方式同步到所有引用他的成员、代付上，返回改动过的订阅
  m = path.match(/^\/api\/people\/([\w-]+)(\/merge)?$/);
  if (m) {
    const id = m[1];
    if (m[2] && method === 'POST') {
      const into = String(((await readJson(req)) as { into?: string }).into ?? '');
      return withRevRetry(async () => {
        const { rev: expectedRev, subscriptions: currentSubs } = await loadSubsWithRev(env);
        const people = await getPeople(env);
        if (!people.some((p) => p.id === id) || !people.some((p) => p.id === into) || into === id) return bad(t('server.personNotFound'), 404);
        const r = mergePeople(people, currentSubs, id, into);
        const subscriptions = r.subs;
        const rev = await writePeople(env, r.people, subscriptions, expectedRev);
        return json({ people: r.people, subscriptions }, 200, rev);
      });
    }
    if (!m[2] && method === 'PUT') {
      let cleaned: Person | undefined;
      try {
        cleaned = cleanPerson((await readJson(req)) as Partial<Person>, id);
      } catch (e) {
        return bad(e instanceof Error ? e.message : t('server.invalidPerson'));
      }
      if (!cleaned) return bad(t('server.invalidPerson'));
      const basePerson = cleaned;
      return withRevRetry(async () => {
        const { rev: expectedRev, subscriptions: currentSubs } = await loadSubsWithRev(env);
        const people = await getPeople(env);
        const old = people.find((x) => x.id === id);
        const p: Person = old?.createdAt ? { ...basePerson, createdAt: old.createdAt } : { ...basePerson };
        const next = old ? people.map((x) => (x.id === id ? p : x)) : [...people, p];
        try {
          validatePeopleAvatars(next);
        } catch (e) {
          return bad(e instanceof Error ? e.message : t('server.invalidPerson'));
        }
        const subscriptions = syncPerson(currentSubs, p);
        const rev = await writePeople(env, next, subscriptions, expectedRev);
        return json({ person: p, subscriptions }, 200, rev);
      });
    }
    if (!m[2] && method === 'DELETE') {
      return withRevRetry(async () => {
        const { rev: expectedRev, subscriptions: currentSubs } = await loadSubsWithRev(env);
        const people = await getPeople(env);
        // 还有合租、代付指向他时不删：先合并到别人名下或从那些订阅里移除，账不会悬空
        const n = refsFor(currentSubs, id).length;
        if (n) return bad(t('server.personInUse', { count: n }), 409);
        const rev = await writePeople(
          env,
          people.filter((x) => x.id !== id),
          [],
          expectedRev,
        );
        return json({ ok: true }, 200, rev);
      });
    }
  }
  const command = path.match(/^\/api\/methods\/([\w-]+)\/(top-up|calibrate)$/);
  if (command && method === 'POST') {
    const body = (await readJson(req)) as SyncOp;
    if (!body?.args || !body.expect) return bad(t('server.invalidMethod'));
    const target = 'method/' + command[1];
    return withRevRetry(async () => {
      const [mode, ...rows] = await env.DB.batch([env.DB.prepare("SELECT value FROM sync_meta WHERE key='mode'"), ...batchReadStmts(env)]);
      const dormant = !syncEnabled((mode.results[0] as { value: string } | undefined)?.value);
      const store = new BatchStore(rows);
      const exec = new SyncExec(env, store, { view: 'ledger.v1', capabilities: SERVER_CAPABILITIES });
      const result = await exec.run({
        name: command[2] === 'top-up' ? 'top_up@1' : 'calibrate_balance@1',
        target,
        args: body.args,
        expect: body.expect,
        at: body.at,
      });
      if (!result.ok) {
        const { reason } = parseRejectReason(result.detail);
        const invalid = result.code === 'invalid';
        return json({ error: t(invalid ? 'server.invalidMethod' : 'server.conflict'), code: result.code, reason }, invalid ? 400 : 409);
      }
      const rev = await mutate(env, store.commitStmts(env, { dormant }), store.initialRev() ?? undefined);
      return json(exec.current(target) ?? null, 200, rev);
    });
  }
  m = path.match(/^\/api\/methods\/([\w-]+)$/);
  if (m) {
    if (method === 'PUT' || method === 'PATCH') {
      const id = m[1];
      const patch = method === 'PATCH';
      const body = (await readJson(req)) as Record<string, unknown>;
      if (patch) {
        try {
          validateToolInput(methodPatchSchema, body);
        } catch {
          return bad(t('server.invalidMethod'));
        }
      } else if (body?.id !== id) return bad(t('server.invalidMethod'));
      const ifMatch = req.headers.get('if-match');
      return withRevRetry(async () => {
        const expectedRev = await getRev(env);
        const methods = await loadMethods(env);
        const prev = methods.find((x) => x.id === id);
        if (patch && !prev) return bad(t('server.invalidMethod'), 404);
        if (!patch && ifMatch !== null && ifMatch.replace(/^(W\/)?"|"$/g, '') !== (prev ? await contentHash(prev) : '-'))
          return json({ error: t('server.writeConflict'), code: 'write_conflict' }, 409);
        const pm = patch ? applyFields(prev!, body) : (body as unknown as PaymentMethod);
        const error = methodError(await getFx(env), methods, prev, pm);
        if (error) return bad(error);
        const lifted = liftWrite('method/' + id, prev, pm, webProjection);
        if (!lifted.ok) return lossy();
        const rev = await upsert(env, 'methods', id, lifted.doc, expectedRev);
        return json(lifted.doc, 200, rev);
      });
    }
    // 删卡：与 MCP update_payment_method action=delete 同一套引用处理（订阅、阶段、单笔、拆分来源、默认支付方式）。
    // ?into=<id> 迁到另一张卡，?clear=1 清空引用；有引用又没选时 409，返回引用数。
    if (method === 'DELETE') {
      const targetId = m[1];
      const q = new URL(req.url).searchParams;
      const into = q.get('into') || (q.get('clear') === '1' ? null : undefined);
      return withRevRetry(async () => {
        const { rev: expectedRev, subscriptions: currentSubs } = await loadSubsWithRev(env);
        const st = { subscriptions: currentSubs, methods: await loadMethods(env), settings: await getSettings(env) } as AppState;
        if (into === undefined && methodReferences(st, targetId).length) return json({ error: t('server.methodInUse'), code: 'in_use' }, 409);
        let r: ReturnType<typeof deleteMethodData>;
        try {
          r = deleteMethodData(st, targetId, into);
        } catch {
          return bad(t('server.invalidMethod'));
        }
        const subscriptions = liftMethodCascade(st, targetId, r.subscriptions, webProjection);
        if (!subscriptions) return lossy();
        const rev = await saveLedgerEdit(env, { settings: r.settings, subscriptions, methods: r.methods }, [targetId], [], expectedRev);
        return json({ ok: true, settings: r.settings, subscriptions, methods: r.methods }, 200, rev);
      });
    }
  }
  // 界面配置：按项合并，两台设备改不同的项互不覆盖
  if (path === '/api/prefs' && method === 'PATCH') {
    const next = mergePrefs((await getKv<Prefs>(env, 'prefs')) ?? {}, await req.json().catch(() => null));
    const rev = await putKv(env, 'prefs', next);
    return json(next, 200, rev);
  }
  if (path === '/api/settings' && method === 'PUT') {
    const cur = await getSettings(env);
    const rawBody = await readJson(req);
    const rawPatch = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? { ...(rawBody as Record<string, unknown>) } : {};
    const implicitKey = '_implicit';
    const implicit = rawPatch[implicitKey] === true;
    delete rawPatch[implicitKey];
    let patch: Partial<Settings> = rawPatch as Partial<Settings>;
    if (implicit) {
      const filtered: Partial<Settings> = {};
      if (typeof rawPatch.languageSeen === 'string' && !isLocale(cur.language) && !isLocale(cur.languageSeen)) {
        filtered.languageSeen = rawPatch.languageSeen;
      }
      if (typeof rawPatch.siteUrl === 'string') {
        const curSite = isValidSiteUrl(cur.siteUrl) ? cur.siteUrl : '';
        if (!curSite || (/^http:\/\//i.test(curSite) && /^https:\/\//i.test(rawPatch.siteUrl))) {
          filtered.siteUrl = rawPatch.siteUrl;
        }
      }
      if (filtered.languageSeen === undefined && filtered.siteUrl === undefined) {
        const refs = { subscriptions: await loadSubs(env), methods: await loadMethods(env) };
        const pruned = pruneSettingsRefs({ ...DEFAULT_SETTINGS, ...cur }, refs.subscriptions, refs.methods);
        return json(pruned, 200, await getRev(env));
      }
      patch = filtered;
    }
    const next = { ...DEFAULT_SETTINGS, ...cur, ...patch, icsToken: cur.icsToken };
    // null 表示清空这个设置
    for (const k of Object.keys(next) as Array<keyof Settings>) if (next[k] === null) delete next[k];
    next.notifyHour = Math.min(23, Math.max(0, Math.round(next.notifyHour)));
    if (next.maxSessions !== undefined) next.maxSessions = Math.min(50, Math.max(1, Math.round(next.maxSessions)));
    // 与 MCP update_settings 同一套校验：只校验改动过的字段，再剔除早已失效的引用
    const refs = { subscriptions: await loadSubs(env), methods: await loadMethods(env), fx: await getFx(env) };
    try {
      checkSettings(refs, { ...DEFAULT_SETTINGS, ...cur }, next);
    } catch (e) {
      return bad(e instanceof Error ? e.message : t('server.invalidAvatar'));
    }
    if (typeof next.siteUrl === 'string' && isValidSiteUrl(next.siteUrl)) next.siteUrl = siteUrl(next.siteUrl);
    const pruned = pruneSettingsRefs(next, refs.subscriptions, refs.methods);
    const rev = await putKv(env, 'settings', pruned);
    if (next.maxSessions !== cur.maxSessions) await pruneSessions(req, env, next.maxSessions ?? DEFAULT_MAX_SESSIONS);
    return json(pruned, 200, rev);
  }
  // 分类表：整表保存；renames（旧名 → 新名）把相关订阅一起改掉，改名、删除时移走订阅都靠它
  if (path === '/api/categories' && method === 'PUT') {
    const b = (await readJson(req)) as { categories?: unknown; renames?: Record<string, unknown> };
    const r = cleanCategories(b.categories);
    if ('error' in r) return bad(r.error);
    const renames: Record<string, string> = {};
    for (const [from, to] of Object.entries(b.renames ?? {})) if (typeof to === 'string' && to.trim()) renames[from] = to.trim();
    return withRevRetry(async () => {
      const { rev: expectedRev, subscriptions: currentSubs } = await loadSubsWithRev(env);
      const changed = renameInSubs(currentSubs, renames);
      const settings = { ...(await getSettings(env)), categories: r.list };
      const rev = await saveSettingsWithSubs(env, settings, changed, expectedRev);
      return json({ settings, subscriptions: changed }, 200, rev);
    });
  }
  if (path === '/api/ics/rotate' && method === 'POST') {
    const cur = await getSettings(env);
    const next = { ...cur, icsToken: randomToken(16) };
    const rev = await putKv(env, 'settings', next);
    return json(next, 200, rev);
  }
  // 完整备份：导出文件可在全新部署上原样恢复
  if (path === '/api/backup' && method === 'GET') {
    // ?files=1：备份（含文件），ZIP 里放备份 JSON 和 files/<sha256> 的原始内容
    if (new URL(req.url).searchParams.get('files') === '1') return backupWithFiles(env);
    const b = await exportAll(env);
    return new Response(JSON.stringify(b, null, 1), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="calends-backup-${b.exportedAt.slice(0, 10)}.json"`,
        'cache-control': 'no-store',
      },
    });
  }
  if (path === '/api/backup' && method === 'POST') {
    let b;
    try {
      b = parseBackup(await readJson(req));
    } catch (e) {
      return bad(e instanceof Error ? e.message : t('server.invalidBackup'));
    }
    const err = invalidIn(b.subscriptions);
    if (err) return bad(err);
    const failed = await backupBeforeReplace(env);
    if (failed) return bad(failed, 502);
    const restored = await restoreAll(env, b);
    const state = await loadState(env);
    return json({ restored, state }, 200, state.rev);
  }
  // 自动备份到 S3 兼容存储或 WebDAV：配置里的密钥不回传；保存后开着就立即备份一次，结果在状态里
  if (path === '/api/autobackup' && method === 'GET') return json(await viewAutoBackup(env));
  if (path === '/api/autobackup' && method === 'PUT') {
    const saved = await saveAutoBackup(env, (await readJson(req)) as AutoBackupInput);
    if (typeof saved === 'string') return bad(saved);
    if (saved.enabled) await runAutoBackup(env, { force: true }).catch(() => undefined);
    return json(await viewAutoBackup(env));
  }
  if (path === '/api/autobackup' && method === 'DELETE') return (await removeAutoBackup(env), json(await viewAutoBackup(env)));
  if (path === '/api/autobackup/run' && method === 'POST') {
    await runAutoBackup(env, { force: true }).catch(() => undefined);
    return json(await viewAutoBackup(env));
  }
  // 匿名使用统计：开关不进设置（不进备份、AI 工具改不了）；浏览器只把页面打开次数交给自己的服务端
  if (path === '/api/telemetry' && method === 'GET') return json(await viewTelemetry(env));
  if (path === '/api/telemetry' && method === 'PUT') return json(await saveTelemetry(env, ((await readJson(req)) as { enabled?: unknown }).enabled === true));
  if (path === '/api/telemetry/counts' && method === 'POST') {
    await countUsage(env, cleanCounts(((await readJson(req)) as { counts?: unknown }).counts));
    return json({ ok: true });
  }
  if (path === '/api/import' && method === 'POST') {
    // 只导入订阅与支付方式；设置走 PUT /api/settings 的校验，这里不再接受
    const body = (await readJson(req)) as { subscriptions?: Subscription[]; methods?: PaymentMethod[]; mode?: 'merge' | 'replace'; client?: unknown };
    const hasExplicitClient = body.client !== undefined;
    let client;
    try {
      client = body.client === undefined ? SERVER_CAPABILITIES : parseCapabilities(body.client);
    } catch {
      return bad('invalid_capabilities');
    }
    const subs = body.subscriptions ?? [];
    const methods = body.methods ?? [];
    if (!Array.isArray(subs) || !Array.isArray(methods) || subs.some((s) => !s || typeof s !== 'object')) return bad(t('server.invalidBackup'));
    const mode = body.mode === 'replace' ? 'replace' : 'merge';
    // 同一 id 出现两次时校验看到的是第一条、入库的是最后一条，关联与指标引用会对不上
    const seen = new Set<string>();
    for (const s of subs) {
      if (seen.has(s?.id)) return bad(t('server.duplicateId', { id: String(s.id) }));
      seen.add(s?.id);
    }
    const validateMethods = (fx: FxTable, existing: PaymentMethod[]) => {
      const ids = new Set(methods.map((m) => m?.id));
      if (ids.size !== methods.length || methods.some((m) => !m)) return t('server.invalidMethod');
      const combined = [...existing.filter((m) => !ids.has(m.id)), ...methods];
      for (const pm of methods) {
        const error = methodError(
          fx,
          combined,
          existing.find((x) => x.id === pm?.id),
          pm,
        );
        if (error) return t('server.invalidItem', { name: pm?.name ?? '?', error });
      }
    };
    if (mode === 'replace') {
      const error = invalidIn(subs, subs) ?? validateMethods(await getFx(env), []);
      if (error) return bad(error);
      const failed = await backupBeforeReplace(env);
      if (failed) return bad(failed, 502);
    }
    const refused = await withRevRetry(async (): Promise<Response | undefined> => {
      // 合并导入可能覆盖别的订阅正在关联的指标或主订阅，按导入后的整个账本查并用 rev 守卫提交
      const { rev: expectedRev, subscriptions: before } = await loadSubsWithRev(env);
      const existingMethods = await loadMethods(env);
      const ctx = { view: 'ledger.v1', capabilities: client } as const;
      const current = { subscriptions: before, methods: existingMethods };
      const incoming = { subscriptions: subs, methods };
      const incompatible = () => json({ error: 'ledger_requires_newer_client', code: 'invalid', reason: 'ledger_requires_newer_client' }, 400);
      if (mode === 'merge') {
        const error = validateMethods(await getFx(env), existingMethods);
        if (error) return bad(error);
      }
      if (!checkWholeLedgerCapability(inspectLedgerRequirements(current), inspectLedgerRequirements(incoming), client, SERVER_CAPABILITIES))
        return incompatible();
      // Use fresh arrays on every retry, so restored fields never leak from a stale snapshot.
      const mergedSubs = [...subs],
        mergedMethods = [...methods];
      if (hasExplicitClient && mode === 'replace' && (ledgerHasUnsupportedFields(current, ctx) || ledgerHasUnsupportedFields(incoming, ctx)))
        return incompatible();
      if (mode === 'merge') {
        const lift = hasExplicitClient ? liftMergeWrite : liftWrite;
        const add = { methods: [] as PaymentMethod[], subscriptions: [] as Subscription[] };
        for (const [i, pm] of methods.entries()) {
          const old = existingMethods.find((m) => m.id === pm.id);
          if (!old) {
            add.methods.push(pm);
            continue;
          }
          const lifted = lift('method/' + pm.id, old, pm, ctx);
          if (!lifted.ok) return lossy();
          mergedMethods[i] = lifted.doc as PaymentMethod;
        }
        for (const [i, sub] of subs.entries()) {
          const old = before.find((s) => s.id === sub.id);
          if (!old) {
            add.subscriptions.push(sub);
            continue;
          }
          const lifted = lift('sub/' + sub.id, old, sub, ctx);
          if (!lifted.ok) return lossy();
          mergedSubs[i] = lifted.doc as Subscription;
          if (hasExplicitClient && !client.protocol.includes('method.delete.v1')) {
            for (const id of unboundMethodsBetween(old, mergedSubs[i])) {
              if (
                hasUnsupportedFields(
                  'method/' + id,
                  existingMethods.find((m) => m.id === id),
                  ctx,
                )
              )
                return lossy();
            }
          }
        }
        if (hasExplicitClient && ledgerHasUnsupportedFields(add, ctx)) return incompatible();
      }
      const imported = new Set(subs.map((s) => s.id));
      const afterSubs = [...(mode === 'merge' ? before.filter((s) => !imported.has(s.id)) : []), ...mergedSubs];
      const err = mode === 'merge' ? invalidIn(mergedSubs, afterSubs) : undefined;
      if (err) return bad(err);
      const linkError =
        meterLinkError(before, afterSubs) ??
        bundleLinkError(before, afterSubs) ??
        (mode === 'merge' ? subs.map((s) => bundleChildrenError(s.id, before, afterSubs)).find(Boolean) : undefined);
      if (linkError) return bad(linkError);
      await replaceAll(env, mergedSubs, mergedMethods, mode, expectedRev);
      return undefined;
    });
    if (refused) return refused;
    // 提交后的迁移与回读不在重试块里：迁移冲突不能让已提交的整库替换再执行一遍；
    // 迁移一直冲突时退回只读回读，照常返回已导入的账本，不让网页提示重试而再提交一次
    const state = await loadState(env).catch((e: unknown) => {
      if (e instanceof RevConflictError || e instanceof WriteConflict) return loadState(env, false);
      throw e;
    });
    return json(state, 200, state.rev);
  }
  if (path === '/api/fx/status' && method === 'GET') {
    const st = await fxStatus(env, await loadState(env));
    return json({ ...st, missing: st.missing.slice(0, 50) });
  }
  if (path === '/api/fx/backfill' && method === 'POST') {
    const raw = await req.text().catch(() => '');
    let tried: Set<string> | undefined;
    if (raw.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return bad(t('server.invalidJson'));
      }
      const list = body && typeof body === 'object' && !Array.isArray(body) ? (body as { tried?: unknown }).tried : undefined;
      if (Array.isArray(list)) {
        const seen = new Set<string>();
        for (const d of list) {
          if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
            seen.add(d);
            if (seen.size >= 2_000) break;
          }
        }
        if (seen.size) tried = seen;
      }
    }
    const result = await backfill(env, await loadState(env), 24, tried);
    return json(result, 200, await getRev(env));
  }
  if (path === '/api/fx/refresh' && method === 'POST') {
    try {
      const fx = await refreshFx(env);
      return json(fx, 200, await getRev(env));
    } catch (e) {
      if (e instanceof WriteConflict || e instanceof RevConflictError) throw e;
      return bad(e instanceof Error ? e.message : t('server.refreshFailed'), 502);
    }
  }
  // AI 助手
  if (path === '/api/assistant/config' && method === 'GET') return json(await viewConfig(env));
  if (path === '/api/assistant/config' && method === 'PUT') return json(await saveConfig(env, (await readJson(req)) as Parameters<typeof saveConfig>[1]));
  if (path === '/api/assistant/test' && method === 'POST')
    return json(await testConfig(env, (await req.json().catch(() => ({}))) as Parameters<typeof testConfig>[1], req.signal));
  // 聊天记录
  if (path === '/api/assistant/chats' && method === 'GET') return json(await listChats(env));
  if (path === '/api/assistant/chats' && method === 'DELETE') return (await clearChats(env), json({ ok: true }));
  {
    const cm = path.match(/^\/api\/assistant\/chats\/([\w-]{1,40})$/);
    if (cm && method === 'PUT') {
      try {
        await saveChat(env, cm[1], await readJson(req));
        return json({ ok: true });
      } catch (e) {
        return bad(e instanceof Error ? e.message : String(e));
      }
    }
    if (cm && method === 'DELETE') {
      await deleteChat(env, cm[1]);
      return json({ ok: true });
    }
  }
  if (path === '/api/assistant/chat' && method === 'POST') {
    const body = (await readJson(req)) as Parameters<typeof chat>[1];
    await countServer(env, 'assistant.messages');
    return chat(env, body, req.signal);
  }
  if (path === '/api/assistant/apply' && method === 'POST') {
    try {
      const result = await apply(env, (await readJson(req)) as Parameters<typeof apply>[1]);
      // A missing revision after commit must not turn a saved change into a retryable error.
      return json(result, 200, await getRev(env).catch(() => undefined));
    } catch (e) {
      // 并发冲突交给外层守卫重算或返回 409
      if (e instanceof WriteConflict) throw e;
      return bad(e instanceof Error ? e.message : String(e), applyErrorStatus(e));
    }
  }
  if (path === '/api/appstore/search' && method === 'GET') {
    const url = new URL(req.url);
    return json({ results: await searchAppStore(url.searchParams.get('q') ?? '', url.searchParams.get('country') ?? 'us') });
  }
  if (path === '/api/appstore/plans' && method === 'GET') {
    const url = new URL(req.url);
    return json(await appStorePlans(url.searchParams.get('id') ?? '', url.searchParams.get('country') ?? 'us'));
  }
  if (path === '/api/notify/mail-status' && method === 'GET') {
    return json(mailStatus(env));
  }
  if (path === '/api/notify/preview' && method === 'GET') {
    const state = await loadState(env);
    const url = new URL(req.url);
    const day = url.searchParams.get('day') ?? todayIn(state.settings.timezone);
    const digests = [buildMonthly(state, day), buildDaily(state, day)].filter(Boolean) as Digest[];
    const log = await env.DB.prepare('SELECT dedupe_key, kind, subject, status, sent_at FROM notify_log ORDER BY sent_at DESC LIMIT 20').all();
    if (url.searchParams.get('html') === '1') {
      // 没有要发的提醒时也给一页可读的说明，不回落成原始 JSON
      const html = digests[0]
        ? renderEmail(digests[0], env.SITE_URL ?? '').html
        : `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(t('notify.previewEmpty'))}</title><p style="font:15px/1.6 system-ui,sans-serif;color:#555;text-align:center;margin-top:20vh">${esc(t('notify.previewEmpty'))}</p>`;
      return applyHtmlSecurityHeaders(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    }
    return json({ day, digests, log: log.results, mail: mailStatus(env) });
  }
  if (path === '/api/notify/test' && method === 'POST') {
    const state = await loadState(env);
    const today = todayIn(state.settings.timezone);
    // 测试信：取未来 30 天内第一个会触发的日报；都没有就发一封样例
    let d: Digest | undefined;
    for (let i = 0; i < 30 && !d; i++) {
      d = buildDaily(state, addDays(today, i));
    }
    const digest: Digest = d
      ? { ...d, key: `test:${today}`, kind: 'test', subject: t('notify.test.subject', { subject: d.subject }) }
      : { key: `test:${today}`, kind: 'test', subject: t('notify.test.sampleSubject'), intro: t('notify.test.sampleIntro'), sections: [], date: today };
    // 可以只测某一个渠道；传入 channel 对象时测试还没保存的配置
    const body = (await req.json().catch(() => ({}))) as { channel?: Channel | string };
    if (body.channel && typeof body.channel === 'object') {
      const c = body.channel;
      return json(await sendDigest(env, { ...state, settings: { ...state.settings, channels: [c] } }, digest, { force: true, only: c.id }));
    }
    return json(await sendDigest(env, state, digest, { force: true, only: typeof body.channel === 'string' ? body.channel : undefined }));
  }
  return bad('not found', 404);
}

async function scheduledNotifications(env: Env, now: number): Promise<AppState> {
  const state = await loadState(env);
  applyLocale(settingsLocale(state.settings));
  // 定时任务没有请求地址：用后台最近一次访问时记下的合法地址
  const savedSite = isValidSiteUrl(state.settings.siteUrl) ? state.settings.siteUrl : '';
  env = { ...env, SITE_URL: siteUrl(env.SITE_URL || savedSite, env.BASE_PATH) };
  const log = await runScheduled(env, state, now);
  if (log.length) console.log('[notify]', log.join('; '));
  return state;
}

/** 写后检查（Docker / Node 且有实时订阅时）：同步头变了就提醒 App；失败只记日志，不影响已算好的响应 */
async function liveAfterWrite(env: Env, opts?: LiveNotifyOptions): Promise<void> {
  if (!nodeLive(env) || !dockerLiveHub.size) return;
  await dockerLiveHub.notifyIfChanged(env, opts).catch((e) => console.error('[live]', e));
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return withLocaleScope(async () => {
      const res = await handleFetch(req, env);
      // 网页 REST、MCP、导入、恢复都提醒所有设备；只有 POST sync 跳过发起方。流式响应里的写入由 LiveHub 的 1 秒兜底检查发现
      if (req.method !== 'GET' && req.method !== 'HEAD') await liveAfterWrite(env, liveNotes.get(req));
      return res;
    });
  },

  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    return withLocaleScope(async () => {
      await handleScheduled(controller, env, ctx);
      await liveAfterWrite(env);
    });
  },
} satisfies ExportedHandler<Env>;

async function handleFetch(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const rawPathname = url.pathname;
  const prefix = normalizeBasePath(env.BASE_PATH);
  url.pathname = stripBase(url.pathname, prefix);
  // 旧域名：页面跳到新域名，接口、MCP、OAuth 发现/令牌端点、日历订阅继续在旧域名上可用
  if (env.OLD_HOSTS && env.SITE_URL && env.OLD_HOSTS.split(',').some((h) => h.trim() === url.hostname)) {
    const keep =
      url.pathname.startsWith('/api/') ||
      url.pathname === '/mcp' ||
      url.pathname.startsWith('/cal/') ||
      rawPathname.startsWith('/.well-known/oauth-') ||
      url.pathname.startsWith('/.well-known/oauth-') ||
      url.pathname === '/oauth/register' ||
      url.pathname === '/oauth/token' ||
      url.pathname === '/oauth/revoke';
    if (!keep) return Response.redirect(`${siteUrl(env.SITE_URL, prefix)}${url.pathname}${url.search}`, 301);
  }
  const configuredSiteUrl = env.SITE_URL ? siteUrl(env.SITE_URL, prefix) : undefined;
  // 没配置 SITE_URL 时，以当前访问的地址作为站点地址（提醒、日历、OAuth 元信息里的链接）；反代 HTTPS 时保留 https 协议
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const reqOrigin = forwardedProto === 'https' && url.protocol === 'http:' ? `https://${url.host}` : url.origin;
  env = { ...env, SITE_URL: configuredSiteUrl || siteUrl(reqOrigin, prefix) };
  try {
    // OAuth 2.1 发现元信息（RFC 9728 & RFC 8414）：同时兼容根目录路径插入形式（/.well-known/.../<base>）与子路径挂载形式（/<base>/.well-known/...）
    const isProtectedResourceMeta =
      url.pathname === '/.well-known/oauth-protected-resource' ||
      url.pathname === '/.well-known/oauth-protected-resource/mcp' ||
      rawPathname === '/.well-known/oauth-protected-resource' ||
      rawPathname === '/.well-known/oauth-protected-resource/mcp' ||
      (!!prefix && (rawPathname === `/.well-known/oauth-protected-resource${prefix}` || rawPathname === `/.well-known/oauth-protected-resource${prefix}/mcp`));
    if (isProtectedResourceMeta) return protectedResourceMetadata(req, env);

    const isAuthServerMeta =
      url.pathname === '/.well-known/oauth-authorization-server' ||
      rawPathname === '/.well-known/oauth-authorization-server' ||
      (!!prefix && rawPathname === `/.well-known/oauth-authorization-server${prefix}`);
    if (isAuthServerMeta) return authorizationServerMetadata(req, env);

    const isOAuthApi = url.pathname === '/oauth/register' || url.pathname === '/oauth/token' || url.pathname === '/oauth/revoke';
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/cal/') || isOAuthApi) await ensureMigrated(env);
    if (url.pathname === '/oauth/register') return await registerClient(req, env);
    if (url.pathname === '/oauth/token') return await tokenEndpoint(req, env);
    if (url.pathname === '/oauth/revoke') return await revokeEndpoint(req, env);
    // 公开页、静态资源不需要文案；接口、MCP、日历订阅按请求或设置切换语言
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/cal/')) {
      if (url.pathname !== '/api/rev') {
        const s = await getSettings(env);
        applyLocale(url.pathname === '/mcp' ? settingsLocale(s) : requestLocale(req, s));
      }
    }
    if (url.pathname.startsWith('/api/')) return await api(req, env, url.pathname, configuredSiteUrl);
    if (url.pathname === '/mcp') {
      // 在浏览器里打开 MCP 地址时，带去连接页查看令牌和配置
      if (req.method === 'GET' && req.headers.get('accept')?.includes('text/html')) return Response.redirect(`${env.SITE_URL}/connect`, 302);
      return await mcp(req, env);
    }
    const cal = url.pathname.match(/^\/cal\/([a-f0-9]{32})\.ics$/);
    if (cal) {
      // 先定长比对令牌，对上了才只读加载账本：猜令牌的请求既得不到计时线索，也不会触发写库
      const token = (await getSettings(env)).icsToken;
      if (!token || !constantEqual(token, cal[1])) return new Response('not found', { status: 404 });
      return new Response(buildIcs(await loadState(env, false), env.SITE_URL ?? ''), {
        headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=1800' },
      });
    }
    const asset = await env.ASSETS.fetch(new Request(url, req));
    // 找不到的文件会回落成首页；/assets/ 下只有脚本和样式，回 200 的 HTML 会被离线缓存记成空白页，如实回 404
    if (url.pathname.startsWith('/assets/') && asset.headers.get('content-type')?.includes('text/html')) {
      return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
    }
    // Assets 对 index.html 等的规范化重定向也必须留在当前安装前缀下。
    const location = asset.headers.get('location');
    if (prefix && asset.status >= 300 && asset.status < 400 && location) {
      const target = new URL(location, url);
      if (target.origin === url.origin) {
        target.pathname = withBase(target.pathname, prefix);
        const headers = new Headers(asset.headers);
        headers.set('location', target.href);
        return new Response(asset.body, { status: asset.status, headers });
      }
    }
    return applyHtmlSecurityHeaders(asset);
  } catch (e) {
    if (e instanceof HttpError) return bad(e.message, e.status);
    if (e instanceof RevConflictError) return bad(e.message, 409);
    if (e instanceof WriteConflict) return json({ error: e.message, code: e.code }, 409);
    console.error(e);
    return bad('server error', 500);
  }
}

/** Tier 3 事件投递：没有打开投递的插件时两步都只读一次插件表、不写任何东西；失败只记日志 */
async function scheduledOutbox(env: Env, now: number): Promise<void> {
  try {
    await scheduledPluginEvents(env, now);
    await flushPluginOutbox(env, now);
  } catch (e) {
    console.error('[plugins:outbox]', e);
  }
}

async function handleScheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  await ensureMigrated(env);
  // 通知每刻钟检查；原有的每日维护仍只在 UTC 整点执行。
  if (new Date(controller.scheduledTime).getUTCMinutes() >= 15) {
    await scheduledNotifications(env, controller.scheduledTime).catch((e) => console.error('[notify]', e));
    await scheduledAutoBackup(env, controller.scheduledTime);
    if (!(await pluginsDormant(env).catch(() => false))) await scheduledOutbox(env, controller.scheduledTime);
    await scheduledCfUpdate(env, env.APP_VERSION || pkg.version, controller.scheduledTime).catch((e) => console.error('[cf-update]', e));
    return;
  }
  const fx = await getFx(env);
  const state = await scheduledNotifications(env, controller.scheduledTime).catch(async (e) => {
    console.error('[notify]', e);
    return loadState(env, false);
  });
  if (state.subscriptions.length || state.methods.length) {
    let refreshing: Promise<FxTable | undefined> | undefined;
    if (!(Date.now() - Date.parse(fx.fetchedAt) <= 20 * 3_600_000)) {
      refreshing = refreshFx(env).catch((e) => {
        console.error('[fx]', e);
        return undefined;
      });
      ctx.waitUntil(refreshing);
    }
    await (async () => {
      const nextFx = refreshing ? await refreshing : undefined;
      await backfill(env, nextFx ? { ...state, fx: nextFx } : state);
    })().catch((e) => console.error('[fx:backfill]', e));
  }
  await scheduledAutoBackup(env, controller.scheduledTime);
  // 零插件短路：从没装过插件且插件表为空时，孤儿清扫、事件投递与更新检查都不跑（零写库、零对象存储列举、零出站）
  const dormant = await pluginsDormant(env).catch(() => false);
  if (!dormant) await scheduledOutbox(env, controller.scheduledTime);
  await sweepFiles(env).catch((e) => console.error('[files]', e));
  await sweepOAuth(env).catch((e) => console.error('[oauth]', e));
  if (!dormant) {
    await sweepPluginOrphans(env).catch((e) => console.error('[plugins]', e));
    // 插件更新检查：只写可用更新缓存，绝不自动升级
    await checkPluginUpdates(env, controller.scheduledTime).catch((e) => console.error('[plugins:updates]', e));
  }
  await reportTelemetry(env).catch((e) => console.error('[telemetry]', e));
  await scheduledCfUpdate(env, env.APP_VERSION || pkg.version, controller.scheduledTime).catch((e) => console.error('[cf-update]', e));
}
