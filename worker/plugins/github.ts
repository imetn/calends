// GitHub 插件分发：固定 Tag 直装、社区发现与每日更新检查。三种部署（install.sh / Docker / Cloudflare）同一套代码，运行时零 git、零 shell。
// - 直装只认 github:owner/repo@v1.2.3（或 owner/repo@1.2.3）：裸仓库、@main / @master / @latest 与 40 位 SHA 一律 400 pin_required；
//   经插件严格档出站只访问 raw.githubusercontent.com，禁止任何跳转（仓库转让或改名后的静默劫持），Tag 必须与清单版本一致。
// - 社区发现主路径是 CI 定时生成的签名索引（community-index.json）：地址与可信公钥（PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY，
//   缺省用 PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY）都配了才用，未签名或验签失败的索引一律拒收，吊销名单只采信验签过的索引。
//   可选的实时 GitHub 搜索只在没配索引、且配了 GITHUB_TOKEN 或独立出口 IP 的 Node 运行时由用户打开市场时触发
//   （刷新锁 + 1 小时缓存 + ETag），定时任务绝不调用；用户输入的 ?q= 只在内存里过滤缓存结果，绝不发给 GitHub。
// - 每日更新检查只写 available_updates 缓存（不推进 plugin_rev），从不自动升级；零插件实例零请求零写库；
//   直装且不在索引里的仓库走 Git Smart HTTP 读 Tag 列表（每天最多 5 个，按实例错峰），全程不调 api.github.com。
import { compareSemver, compareSemverLoose, hasControlChar, isStrictSemver, normalizeAssetPath, PLUGIN_ID_RE } from '../../shared/plugin-contract.ts';
import { fnv1a } from '../../shared/billing.ts';
import type { Env } from '../env.ts';
import { EgressError, egressPlugin } from '../egress.ts';
import { HttpError } from '../http.ts';
import { isPublicHttpsUrl } from '../url-guard.ts';
import { officialCatalog } from './catalog.ts';
import {
  OFFICIAL_REGISTRY_KEY,
  getOfficialRegistry,
  parseRevokedIds,
  readMetaJson,
  verifyRegistryPayload,
  writeMetaJson,
  type CachedRegistry,
} from './registry.ts';
import { metaKey } from './schema.ts';
import { guardStmt, listPlugins, sha256Hex, type InstalledPlugin } from './store.ts';

export const GITHUB_USER_AGENT = 'Calends-Plugin-Platform/1.0';
export const RAW_HOST = 'raw.githubusercontent.com';
export const POINTER_MAX_BYTES = 16 * 1024;
export const GITHUB_BUNDLE_MAX_BYTES = 3 * 1024 * 1024;
export const COMMUNITY_INDEX_MAX_BYTES = 1024 * 1024;
export const COMMUNITY_MAX_ITEMS = 1000;
export const COMMUNITY_TTL_MS = 60 * 60_000;
export const UPDATE_CHECK_INTERVAL_MS = 20 * 3_600_000;
export const GIT_PROBES_PER_DAY = 5;
export const GITHUB_SEARCH_URL = 'https://api.github.com/search/repositories?q=topic:calends-plugin+archived:false+fork:false&sort=stars&per_page=100';

export const COMMUNITY_INDEX_KEY = 'community_index';
export const COMMUNITY_LOCK_KEY = 'community_refresh_lock';
export const AVAILABLE_UPDATES_KEY = 'available_updates';

const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const headers = { 'user-agent': GITHUB_USER_AGENT };

// ---------- 固定引用 ----------

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const FLOATING = new Set(['main', 'master', 'latest', 'head', 'trunk', 'develop', 'dev']);

export interface PinnedRef {
  owner: string;
  repo: string;
  tag: string;
  /** 规范来源：github:<owner 小写>/<repo 小写>@<tag> */
  sourceRef: string;
}

export const stripLeadingV = (tag: string) => (/^v\d/.test(tag) ? tag.slice(1) : tag);
/** 只认 v1.2.3 或 1.2.3 形式的严格 SemVer Tag */
export const isPinnedTag = (tag: string) => isStrictSemver(stripLeadingV(tag)) && (tag === stripLeadingV(tag) || tag.startsWith('v'));

/** 解析 github:owner/repo@v1.2.3；不带 Tag、浮动分支、裸 SHA 与非 SemVer 的 Tag 一律 400 pin_required */
export function parsePinnedRef(raw: unknown): PinnedRef {
  if (typeof raw !== 'string' || raw.length > 200) throw bad('a pinned GitHub reference is required', 'invalid_request');
  const s = raw.trim().replace(/^github:/i, '');
  const m = /^([^/@\s]+)\/([^/@\s]+)(?:@(.*))?$/.exec(s);
  if (!m || !OWNER_RE.test(m[1]) || !REPO_RE.test(m[2]) || m[2] === '.' || m[2] === '..' || m[2].endsWith('.git'))
    throw bad('invalid GitHub repository', 'invalid_request');
  const [, owner, repo, tag] = m;
  const pin = () => bad('pin a release tag such as owner/repo@v1.2.3', 'pin_required');
  if (tag === undefined || !tag) throw pin();
  if (FLOATING.has(tag.toLowerCase()) || /^[0-9a-f]{7,40}$/i.test(tag) || !isPinnedTag(tag)) throw pin();
  return { owner, repo, tag, sourceRef: `github:${owner.toLowerCase()}/${repo.toLowerCase()}@${tag}` };
}

const rawUrl = (r: PinnedRef, path: string) =>
  `https://${RAW_HOST}/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}/refs/tags/${encodeURIComponent(r.tag)}/${path
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;

/** 经严格档访问 GitHub：只放行指定主机、禁止跳转、带固定 User-Agent；出站错误统一成 502 */
async function githubGet(url: string, host: string, maxBytes: number, extra: Record<string, string> = {}) {
  try {
    return await egressPlugin(url, { allowedHosts: [host], maxRedirects: 0, maxBytes, headers: { ...headers, ...extra } });
  } catch (e) {
    if (e instanceof EgressError) throw bad(`GitHub request failed: ${e.code}`, e.code === 'too-large' ? 'github_too_large' : 'github_failed', 502);
    throw e;
  }
}

/** calends-plugin.json 里的 bundle 相对路径：最多 4 段、以 .json 结尾、不许 % .. 与反斜杠 */
export function pointerBundlePath(raw: unknown): string {
  if (!isObj(raw)) throw bad('calends-plugin.json must be an object', 'invalid_pointer', 422);
  const p = raw.bundle === undefined ? 'bundle.json' : raw.bundle;
  if (
    typeof p !== 'string' ||
    !p.endsWith('.json') ||
    p.includes('%') ||
    p.includes('..') ||
    p.includes('\\') ||
    p.split('/').length > 4 ||
    !normalizeAssetPath(p)
  )
    throw bad('invalid bundle path in calends-plugin.json', 'invalid_pointer', 422);
  return p;
}

/**
 * 已知的吊销名单：只读缓存，不为此发请求。只采信验过签的来源：官方签名目录（地址与当前配置一致）与验签通过的社区索引；
 * 未签名的社区数据（旧版缓存、实时搜索）里的吊销名单一概不用。
 * 两个来源各自限量再合并：合在一起截断会漏掉排在后面的。
 * 没有缓存时是空集；数据库读失败照常抛出，由调用方停下，不能当成「没有吊销」。
 */
export async function knownRevokedIds(env: Env): Promise<Set<string>> {
  const [official, community] = await Promise.all([
    readMetaJson<CachedRegistry>(env, OFFICIAL_REGISTRY_KEY),
    readMetaJson<CachedCommunity>(env, COMMUNITY_INDEX_KEY),
  ]);
  const officialIds = official?.registry && official.registry.url === env.PLUGIN_OFFICIAL_REGISTRY_URL ? (official.registry.revokedIds ?? []) : [];
  const communityIds = community?.source === 'index' && community.signed === true ? (community.revokedIds ?? []) : [];
  return new Set([...parseRevokedIds(officialIds), ...parseRevokedIds(communityIds)]);
}

/** 提交那一刻仍没被吊销：名单与 knownRevokedIds 同一口径，放进写入的同一个 batch */
export const notRevokedGuardStmt = (env: Env, id: string): D1PreparedStatement =>
  guardStmt(
    env,
    'live',
    `EXISTS (SELECT 1 FROM kv, json_each(kv.value, '$.registry.revokedIds') j
             WHERE kv.key = ?1 AND json_extract(kv.value, '$.registry.url') = ?2 AND j.value = ?4)
     OR EXISTS (SELECT 1 FROM kv, json_each(kv.value, '$.revokedIds') j
                WHERE kv.key = ?3 AND json_extract(kv.value, '$.source') = 'index' AND json_extract(kv.value, '$.signed') = 1 AND j.value = ?4)`,
    metaKey(OFFICIAL_REGISTRY_KEY),
    env.PLUGIN_OFFICIAL_REGISTRY_URL ?? null,
    metaKey(COMMUNITY_INDEX_KEY),
    id,
  );

/** 已吊销的插件：安装、预览、升级、回滚与运行路径统一拒绝 */
export async function assertNotRevoked(env: Env, id: unknown): Promise<void> {
  if (typeof id === 'string' && (await knownRevokedIds(env)).has(id)) throw bad('this plugin has been revoked', 'plugin_revoked', 403);
}

export interface GithubBundle {
  bundle: { manifest: unknown; assets?: unknown };
  ref: PinnedRef;
  bundleSha256: string;
}

/** 按固定 Tag 下载插件包：可选的 calends-plugin.json 指针，再取包、算哈希、核对 Tag 与清单版本、核对吊销名单 */
export async function fetchGithubBundle(env: Env, rawRef: unknown): Promise<GithubBundle> {
  const ref = parsePinnedRef(rawRef);
  const pointer = await githubGet(rawUrl(ref, 'calends-plugin.json'), RAW_HOST, POINTER_MAX_BYTES);
  let path = 'bundle.json';
  if (pointer.ok) {
    let doc: unknown;
    try {
      doc = pointer.json();
    } catch {
      throw bad('calends-plugin.json is not JSON', 'invalid_pointer', 422);
    }
    path = pointerBundlePath(doc);
  } else if (pointer.status !== 404) throw bad(`GitHub returned HTTP ${pointer.status}`, 'github_failed', 502);
  const res = await githubGet(rawUrl(ref, path), RAW_HOST, GITHUB_BUNDLE_MAX_BYTES);
  if (res.status === 404) throw bad('bundle not found at this tag', 'not_found', 404);
  if (!res.ok) throw bad(`GitHub returned HTTP ${res.status}`, 'github_failed', 502);
  const bundleSha256 = await sha256Hex(res.bytes);
  let bundle: unknown;
  try {
    bundle = res.json();
  } catch {
    throw bad('bundle is not JSON', 'invalid_bundle');
  }
  if (!isObj(bundle) || !isObj(bundle.manifest)) throw bad('invalid bundle', 'invalid_bundle');
  if (stripLeadingV(ref.tag) !== bundle.manifest.version) throw bad('tag does not match manifest version', 'tag_version_mismatch', 422);
  await assertNotRevoked(env, bundle.manifest.id);
  // 只取清单与资源：包里自带的配置、密钥与风险确认一概不采信
  return { bundle: { manifest: bundle.manifest, ...(isObj(bundle.assets) ? { assets: bundle.assets } : {}) }, ref, bundleSha256 };
}

// ---------- 社区发现 ----------

export interface CommunityItem {
  origin: 'github';
  unreviewed: true;
  repo: string;
  author: string;
  stars: number;
  description?: string;
  license?: string;
  latestTag?: string;
}

export interface CachedCommunity {
  cachedAt: string;
  source: 'index' | 'search';
  items: CommunityItem[];
  revokedIds: string[];
  serial?: number;
  etag?: string;
  /** 验签通过的索引才为 true：只有这时 items 与 revokedIds 才被采信 */
  signed?: boolean;
}

/** 展示用文字：去掉控制字符与双向覆盖字符，限长 */
function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').trim();
  return s ? s.slice(0, max) : undefined;
}

function communityItem(x: unknown): CommunityItem | undefined {
  if (!isObj(x)) return undefined;
  const repo = typeof x.repo === 'string' ? x.repo : typeof x.full_name === 'string' ? x.full_name : '';
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(repo);
  if (!m || !OWNER_RE.test(m[1]) || !REPO_RE.test(m[2])) return undefined;
  const latestTag = typeof x.latestTag === 'string' && isPinnedTag(x.latestTag) ? x.latestTag : undefined;
  const license = cleanText(isObj(x.license) ? x.license.spdx_id : x.license, 40);
  const stars = Number(x.stars ?? x.stargazers_count);
  return {
    origin: 'github',
    unreviewed: true,
    repo: `${m[1]}/${m[2]}`,
    author: cleanText(typeof x.author === 'string' ? x.author : isObj(x.owner) ? x.owner.login : m[1], 60) ?? m[1],
    stars: Number.isSafeInteger(stars) && stars >= 0 ? stars : 0,
    ...opt('description', cleanText(x.description, 300)),
    ...opt('license', license && !hasControlChar(license) ? license : undefined),
    ...opt('latestTag', latestTag),
  };
}
const opt = <K extends string, V>(k: K, v: V | undefined) => (v === undefined ? {} : ({ [k]: v } as Record<K, V>));

/** 社区索引载荷：{ serial?, revokedIds?, plugins: [{ repo, author, stars, description, license, latestTag }] } */
export function parseCommunityIndex(payload: unknown): Omit<CachedCommunity, 'cachedAt' | 'source'> {
  if (!isObj(payload) || !Array.isArray(payload.plugins)) throw bad('malformed community index', 'registry_invalid');
  if (payload.serial !== undefined && !(Number.isSafeInteger(payload.serial) && (payload.serial as number) > 0))
    throw bad('malformed community index', 'registry_invalid');
  const revokedIds = parseRevokedIds(payload.revokedIds);
  const seen = new Set<string>();
  const items: CommunityItem[] = [];
  for (const raw of payload.plugins.slice(0, COMMUNITY_MAX_ITEMS)) {
    const it = communityItem(raw);
    if (!it || seen.has(it.repo.toLowerCase())) continue;
    seen.add(it.repo.toLowerCase());
    items.push(it);
  }
  return { items, revokedIds, ...(payload.serial !== undefined ? { serial: payload.serial as number } : {}) };
}

/** 只在内存里过滤：用户的搜索词绝不发给 GitHub */
export function filterCommunity(items: readonly CommunityItem[], q: unknown): CommunityItem[] {
  const k = typeof q === 'string' ? q.trim().toLowerCase().slice(0, 100) : '';
  if (!k) return [...items];
  return items.filter((x) => x.repo.toLowerCase().includes(k) || x.author.toLowerCase().includes(k) || (x.description ?? '').toLowerCase().includes(k));
}

const liveSearchAllowed = (env: Env) => !!env.GITHUB_TOKEN || !!env.RUNTIME;
/** 社区索引的可信公钥：专用公钥优先，缺省用官方目录公钥；两者都没有时不用索引 */
const communityIndexKey = (env: Env) => env.PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY || env.PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY || '';
const indexConfigured = (env: Env) => !!env.PLUGIN_COMMUNITY_INDEX_URL && isPublicHttpsUrl(env.PLUGIN_COMMUNITY_INDEX_URL) && !!communityIndexKey(env);

/** 刷新锁：同一时间只有一个请求去拉，另一个直接用缓存；锁 2 分钟自动过期 */
async function takeLock(env: Env, now: number): Promise<boolean> {
  const until = new Date(now + 120_000).toISOString();
  const res = await env.DB.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE kv.value < ?3`,
  )
    .bind(metaKey(COMMUNITY_LOCK_KEY), until, new Date(now).toISOString())
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

async function fetchIndex(env: Env, prev: CachedCommunity | undefined): Promise<Omit<CachedCommunity, 'cachedAt'>> {
  const url = env.PLUGIN_COMMUNITY_INDEX_URL!;
  const host = new URL(url).hostname.toLowerCase();
  const res = await egressPlugin(url, {
    allowedHosts: [host],
    maxRedirects: 0,
    maxBytes: COMMUNITY_INDEX_MAX_BYTES,
    headers: { ...headers, accept: 'application/json' },
  });
  if (!res.ok) throw bad(`community index returned HTTP ${res.status}`, 'registry_failed', 502);
  let doc: unknown;
  try {
    doc = res.json();
  } catch {
    throw bad('malformed community index', 'registry_invalid');
  }
  // 必须是签名封套且验签通过：明文载荷一律拒收（未签名的数据不能填充条目，更不能填充吊销名单）
  if (!isObj(doc) || !(await verifyRegistryPayload(doc.payload, doc.signature, communityIndexKey(env))))
    throw bad('community index signature is invalid', 'registry_signature', 422);
  const parsed = parseCommunityIndex(doc.payload);
  if (prev?.source === 'index' && prev.signed === true && prev.serial !== undefined && (parsed.serial ?? 0) < prev.serial)
    throw bad('community index serial went backwards', 'registry_rollback', 422);
  return { source: 'index', signed: true, ...parsed };
}

async function fetchSearch(env: Env, prev: CachedCommunity | undefined): Promise<Omit<CachedCommunity, 'cachedAt'> | 'not-modified'> {
  const extra: Record<string, string> = { accept: 'application/vnd.github+json' };
  if (env.GITHUB_TOKEN) extra.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  if (prev?.source === 'search' && prev.etag) extra['if-none-match'] = prev.etag;
  const res = await githubGet(GITHUB_SEARCH_URL, 'api.github.com', COMMUNITY_INDEX_MAX_BYTES, extra);
  if (res.status === 304) return 'not-modified';
  if (!res.ok) throw bad(`GitHub search returned HTTP ${res.status}`, 'github_failed', 502);
  const body = res.json<{ items?: unknown[] }>();
  const parsed = parseCommunityIndex({ plugins: Array.isArray(body?.items) ? body.items : [] });
  const etag = res.headers.get('etag');
  // 搜索结果未签名：不带吊销名单
  return { source: 'search', items: parsed.items, revokedIds: [], ...(etag && etag.length < 200 ? { etag } : {}) };
}

export interface CommunityState {
  items: CommunityItem[];
  source: 'index' | 'search' | 'none';
  stale: boolean;
  cachedAt?: string;
}

/**
 * 社区目录：签名索引优先，可选实时搜索兜底；1 小时缓存在 kv（不推进 plugin_rev），失败沿用上次成功的副本。
 * indexOnly（定时任务）只读签名索引：即使配了 GITHUB_TOKEN 或运行在 Node 上，也绝不调用 GitHub 搜索。
 */
export async function getCommunity(env: Env, o: { force?: boolean; now?: number; indexOnly?: boolean } = {}): Promise<CommunityState> {
  const now = o.now ?? Date.now();
  const useIndex = indexConfigured(env);
  if (!useIndex && (o.indexOnly || !liveSearchAllowed(env))) return { items: [], source: 'none', stale: false };
  const raw = await readMetaJson<CachedCommunity>(env, COMMUNITY_INDEX_KEY);
  // 只认与当前模式一致的缓存：用索引时只认验过签的索引缓存（旧版明文缓存作废），用搜索时只认搜索缓存
  const cache = raw && (useIndex ? raw.source === 'index' && raw.signed === true : raw.source === 'search') ? raw : undefined;
  const fresh = cache && !o.force && now - Date.parse(cache.cachedAt) < COMMUNITY_TTL_MS;
  if (fresh) return { items: cache.items, source: cache.source, stale: false, cachedAt: cache.cachedAt };
  if (!(await takeLock(env, now)))
    return cache ? { items: cache.items, source: cache.source, stale: true, cachedAt: cache.cachedAt } : { items: [], source: 'none', stale: true };
  try {
    const got = useIndex ? await fetchIndex(env, cache) : await fetchSearch(env, cache);
    const cachedAt = new Date(now).toISOString();
    const next: CachedCommunity = got === 'not-modified' ? { ...cache!, cachedAt } : { ...got, cachedAt };
    await writeMetaJson(env, COMMUNITY_INDEX_KEY, next);
    return { items: next.items, source: next.source, stale: false, cachedAt };
  } catch (e) {
    console.warn('[plugins:community]', e instanceof Error ? e.message : e);
    return cache ? { items: cache.items, source: cache.source, stale: true, cachedAt: cache.cachedAt } : { items: [], source: 'none', stale: true };
  }
}

// ---------- 每日更新检查 ----------

export interface AvailableUpdate {
  version: string;
  tag?: string;
  source: 'official' | 'registry' | 'github';
}

export interface AvailableUpdates {
  checkedAt: string;
  updates: Record<string, AvailableUpdate>;
  /** 已装插件中被吊销的 ID */
  revoked: string[];
  /** 下一轮从直装仓库列表的哪个位置开始探测（错峰） */
  probeOffset?: number;
}

export const readAvailableUpdates = async (env: Env): Promise<AvailableUpdates | undefined> =>
  readMetaJson<AvailableUpdates>(env, AVAILABLE_UPDATES_KEY).catch(() => undefined);

/** 已装插件当前可用的更新（只给仍然更高的版本，已经升级过的不再提示） */
export function updatesFor(plugins: readonly InstalledPlugin[], stored: AvailableUpdates | undefined): Record<string, AvailableUpdate> {
  const out: Record<string, AvailableUpdate> = {};
  for (const p of plugins) {
    const u = stored?.updates[p.id];
    if (u && compareSemverLoose(u.version, p.version) > 0) out[p.id] = u;
  }
  return out;
}

const repoOf = (p: InstalledPlugin) => {
  const m = /^github:([^/@\s]+)\/([^/@\s]+)@/.exec(p.sourceRef ?? '');
  return m ? { owner: m[1], repo: m[2] } : undefined;
};

/** Git Smart HTTP 的 Tag 列表：pkt-line 里每行「<sha> refs/tags/<tag>」，去掉 ^{} 的剥离引用 */
export function parseGitTags(text: string): string[] {
  const out = new Set<string>();
  // eslint-disable-next-line no-control-regex
  for (const m of text.matchAll(/[0-9a-f]{40} refs\/tags\/([^\s^\u0000]+)(?=[\s\u0000^])/g)) out.add(m[1]);
  return [...out];
}

async function latestGitTag(owner: string, repo: string): Promise<string | undefined> {
  const res = await githubGet(
    `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/info/refs?service=git-upload-pack`,
    'github.com',
    1024 * 1024,
  );
  if (!res.ok) return undefined;
  const tags = parseGitTags(res.text()).filter(isPinnedTag);
  return tags.sort((a, b) => compareSemver(stripLeadingV(a), stripLeadingV(b))).at(-1);
}

/** 本实例每天在哪个整点检查：按站点地址散开，免得所有实例同一时刻打到 GitHub 与目录 CDN */
export const updateCheckHour = (env: Env) => fnv1a(env.SITE_URL || env.PLUGIN_OFFICIAL_REGISTRY_URL || 'calends') % 24;

/**
 * 每日更新检查（定时任务）：没装插件时零请求零写库；同一实例每天一次（错峰整点，或距上次超过 20 小时）。
 * 结果只写 available_updates 缓存，不推进 plugin_rev / plugin_data_rev，也从不自动升级。
 */
export async function checkPluginUpdates(env: Env, now = Date.now()): Promise<AvailableUpdates | undefined> {
  const { plugins } = await listPlugins(env);
  if (!plugins.length) return undefined;
  const prev = await readAvailableUpdates(env);
  const since = prev ? now - Date.parse(prev.checkedAt) : Infinity;
  const due = since >= UPDATE_CHECK_INTERVAL_MS && (new Date(now).getUTCHours() === updateCheckHour(env) || since >= 26 * 3_600_000);
  if (!due) return undefined;
  const updates: Record<string, AvailableUpdate> = {};
  const offer = (p: InstalledPlugin, u: AvailableUpdate) => {
    if (!isStrictSemver(u.version) || compareSemverLoose(u.version, p.version) <= 0) return;
    const cur = updates[p.id];
    if (!cur || compareSemver(u.version, cur.version) > 0) updates[p.id] = u;
  };
  // 随宿主打包的官方插件：不发请求
  const builtin = new Map(officialCatalog().map((x) => [x.id, x.version]));
  for (const p of plugins) if (p.sourceType === 'official' && builtin.has(p.id)) offer(p, { version: builtin.get(p.id)!, source: 'official' });
  const official = await getOfficialRegistry(env, { now }).catch(() => undefined);
  // 过期的官方目录不再提示更新（安装也会被拒）；官方来源只认服务端写入的 sourceType === 'official'
  if (official?.registry && !official.registry.expired)
    for (const e of official.registry.entries) {
      const p = plugins.find((x) => x.id === e.id && x.sourceType === 'official');
      if (p) offer(p, { version: e.version, source: 'official' });
    }
  const github = plugins.filter((p) => p.sourceType === 'github' && repoOf(p));
  const notIndexed: InstalledPlugin[] = [];
  if (github.length) {
    // 定时任务只读签名索引：绝不调用 api.github.com 搜索
    const community = await getCommunity(env, { now, indexOnly: true }).catch(() => undefined);
    const byRepo = new Map((community?.items ?? []).map((x) => [x.repo.toLowerCase(), x]));
    for (const p of github) {
      const r = repoOf(p)!;
      const hit = byRepo.get(`${r.owner}/${r.repo}`.toLowerCase());
      if (hit?.latestTag) offer(p, { version: stripLeadingV(hit.latestTag), tag: hit.latestTag, source: 'github' });
      else notIndexed.push(p);
    }
  }
  // 不在索引里的直装仓库：每天最多探测 5 个，起点逐日轮转
  let probeOffset = prev?.probeOffset ?? 0;
  if (notIndexed.length) {
    const sorted = notIndexed.sort((a, b) => a.id.localeCompare(b.id));
    const start = probeOffset % sorted.length;
    const batch = [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, GIT_PROBES_PER_DAY);
    for (const p of batch) {
      const r = repoOf(p)!;
      const tag = await latestGitTag(r.owner, r.repo).catch(() => undefined);
      if (tag) offer(p, { version: stripLeadingV(tag), tag, source: 'github' });
    }
    probeOffset = (start + batch.length) % sorted.length;
  }
  const revoked = await knownRevokedIds(env);
  const out: AvailableUpdates = {
    checkedAt: new Date(now).toISOString(),
    updates,
    revoked: plugins.filter((p) => revoked.has(p.id) && PLUGIN_ID_RE.test(p.id)).map((p) => p.id),
    ...(notIndexed.length ? { probeOffset } : {}),
  };
  await writeMetaJson(env, AVAILABLE_UPDATES_KEY, out);
  return out;
}
