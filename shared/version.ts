/**
 * 版本号比较与「检查更新」的纯逻辑：不碰浏览器和网络，浏览器端的请求与缓存在 app/src/update-check.ts。
 */
import { fallbackChain, isLocale, LOCALES, type Locale } from './i18n.ts';

/** 发布仓库：最新稳定版取它的 releases/latest（GitHub 已排除 prerelease 和 draft） */
export const RELEASE_REPO = 'imetn/calends';
export const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
/** 全部版本列表：跨了几个版本升级时，中间版本的说明只能去这里看 */
export const RELEASES_PAGE = `https://github.com/${RELEASE_REPO}/releases`;
/** 每台设备自动检查的最短间隔：每 6 小时最多一次，避免频繁请求 GitHub 接口，同时当天内能看到新版本 */
export const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
/** 打开设置页时，上次检查早于这个间隔就再查一次，版本行不显示过时的「已是最新」 */
export const SETTINGS_CHECK_INTERVAL = 5 * 60 * 1000;

interface SemVer {
  core: [number, number, number];
  pre: string[];
}

/** 解析 x.y.z（可带 v 前缀、-预发布、+构建信息）；不是语义化版本返回 null */
export function parseVersion(input: string): SemVer | null {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

/** 按语义化版本优先级比较：a 较新为正、较旧为负、相同为 0；任一方无法解析返回 null */
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  // 正式版高于同号预发布版
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** latest 是否比 current 新；任一方不是语义化版本（如开发构建）时不算有新版 */
export function isNewer(latest: string | undefined, current: string): boolean {
  if (!latest) return false;
  const c = compareVersions(latest, current);
  return c !== null && c > 0;
}

/** 显示用：去掉 v 前缀 */
export const plainVersion = (v: string) => v.trim().replace(/^v/, '');

/** 更新内容摘录的一块：小标题、段落或列表项，都是纯文本 */
export interface ReleaseNote {
  kind: 'h' | 'p' | 'li';
  text: string;
}

export interface ReleaseInfo {
  version: string;
  url: string;
  /** release 正文的默认摘录；没有正文、或是旧版本存下的缓存时没有这一项 */
  notes?: ReleaseNote[];
  /** 多语言 release 正文按语言拆出的摘录（存在多语言区块时写入）；展示时按用户当前语言的 fallbackChain 选择 */
  notesByLocale?: Partial<Record<Locale, ReleaseNote[]>>;
  /** 发布清单与签名是否已上传至该 Release（缺省表示未知/旧缓存） */
  manifestReady?: boolean;
  /** Cloudflare 专用发布清单与签名是否已上传至该 Release */
  cfManifestReady?: boolean;
}

/** 摘录最多保留的段落和列表项（小标题不计） */
export const RELEASE_NOTES_MAX = 8;
/** 单条上限只防异常正文撑大缓存；条数已限制面板长度，正常的条目应完整显示 */
const NOTE_TEXT_MAX = 1000;
const NOTES_STORED_MAX = 40;
/** 只有命令、校验值、附件的小节：对决定升不升级没帮助 */
const SKIP_SECTION = /^(images?|docker( images?)?|assets|checksums?|镜像|容器镜像|鏡像|イメージ|チェックサム)\b/i;
/** 升级注意事项（迁移、不兼容改动）优先保留，不被前面的条目挤掉 */
const PIN_SECTION = /upgrad|breaking|migrat|升级|迁移|升級|遷移|アップグレード|업그레이드/i;

const LOCALE_ALIASES: Record<string, Locale> = {
  en: 'en',
  'en-us': 'en',
  'en-gb': 'en',
  english: 'en',
  'en-au': 'en-AU',
  zh: 'zh-CN',
  cn: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-hans': 'zh-CN',
  chinese: 'zh-CN',
  中文: 'zh-CN',
  简体中文: 'zh-CN',
  'zh-tw': 'zh-TW',
  'zh-hant': 'zh-TW',
  繁體中文: 'zh-TW',
  繁体中文: 'zh-TW',
  '繁體中文（台灣）': 'zh-TW',
  'zh-hk': 'zh-HK',
  '繁體中文（香港）': 'zh-HK',
  ja: 'ja',
  jp: 'ja',
  japanese: 'ja',
  日本語: 'ja',
  ko: 'ko',
  kr: 'ko',
  korean: 'ko',
  한국어: 'ko',
  es: 'es',
  spanish: 'es',
  español: 'es',
  fr: 'fr',
  french: 'fr',
  français: 'fr',
  de: 'de',
  german: 'de',
  deutsch: 'de',
  pt: 'pt-BR',
  'pt-br': 'pt-BR',
  portuguese: 'pt-BR',
  português: 'pt-BR',
  'português (brasil)': 'pt-BR',
  ru: 'ru',
  russian: 'ru',
  русский: 'ru',
  tr: 'tr',
  turkish: 'tr',
  türkçe: 'tr',
  id: 'id',
  indonesian: 'id',
  'bahasa indonesia': 'id',
  vi: 'vi',
  vietnamese: 'vi',
  'tiếng việt': 'vi',
};

/** 识别 release 语言标签或语言小节名（如 zh-CN、🇨🇳 简体中文、日本語），不认识返回 undefined */
export function parseReleaseLocale(raw: string): Locale | undefined {
  const cleaned = plainInline(raw)
    .replace(/^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Symbol}\p{Punctuation}\uFE0F\u200D\s]+/u, '')
    .replace(/[_]+/g, '-')
    .trim();
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (LOCALE_ALIASES[lower]) return LOCALE_ALIASES[lower];
  const exact = LOCALES.find((l) => l.code.toLowerCase() === lower);
  return exact?.code;
}

/** 根据正文里中文字符占比判断无标记默认段属于中文还是英文 */
function guessDefaultLocale(text: string): Locale {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk >= 12 && cjk * 2 >= latin ? 'zh-CN' : 'en';
}

/** 行内 Markdown 去掉标记只留文字：图片、链接地址、HTML 标签、强调和代码记号都不保留 */
function plainInline(s: string): string {
  const text = s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/\*([^*\s][^*]*?)\*/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!>|~])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > NOTE_TEXT_MAX ? clip(text) : text;
}

/**
 * 过长时尽量停在整句处，句子太长才在词边界截断；只要丢了内容就以省略号结尾，不悄悄少一截。
 * 分号不算句末，否则会停在半句话上。
 */
function clip(text: string): string {
  // 句末之后要留「 …」两个字符；多取一个字符，让句号后面是不是空白看得到（避免把 1.47 的点当句末）
  const room = NOTE_TEXT_MAX - 2;
  const ends = [...text.slice(0, room + 1).matchAll(/[.!?](?=\s)|[。！？]/g)].map((m) => m.index + 1).filter((i) => i <= room);
  const end = ends.length ? ends[ends.length - 1] : 0;
  if (end >= room / 2) {
    const s = text.slice(0, end);
    return /[。！？]$/.test(s) ? `${s}…` : `${s} …`;
  }
  const cut = text.slice(0, NOTE_TEXT_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space >= NOTE_TEXT_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * 把 release 正文（Markdown）摘成几句纯文本：去掉代码块、表格和镜像等小节，
 * 升级注意事项优先，其余按原顺序取到 max 条为止；没有小标题时就是前 max 条。
 */
export function releaseNotes(body: string, max = RELEASE_NOTES_MAX): ReleaseNote[] {
  interface Section {
    heading?: string;
    items: string[];
    kinds: Array<'p' | 'li'>;
  }
  const sections: Section[] = [{ items: [], kinds: [] }];
  let cur = sections[0];
  let para: string[] = [];
  let inList = false;
  let fence: string | null = null;
  const flush = () => {
    if (para.length) {
      cur.items.push(para.join(' '));
      cur.kinds.push('p');
    }
    para = [];
  };
  const src = body.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  for (const raw of src.split('\n')) {
    const fenceMark = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence) {
      if (fenceMark && fenceMark[0] === fence[0] && fenceMark.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMark) {
      flush();
      inList = false;
      fence = fenceMark;
      continue;
    }
    const line = raw.replace(/^\s*>\s?/, '');
    if (!line.trim()) {
      flush();
      inList = false;
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      inList = false;
      cur = { heading: plainInline(heading[1]), items: [], kinds: [] };
      sections.push(cur);
      continue;
    }
    // 分隔线、表格不进摘录
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line) || /^\s*\|/.test(line)) {
      flush();
      inList = false;
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      cur.items.push(item[1]);
      cur.kinds.push('li');
      inList = true;
      continue;
    }
    // 列表项的续行接到上一项
    if (inList && /^\s+\S/.test(line)) cur.items[cur.items.length - 1] += ` ${line.trim()}`;
    else {
      inList = false;
      para.push(line.trim());
    }
  }
  flush();

  const kept = sections.filter((s) => !(s.heading && SKIP_SECTION.test(s.heading))).map((s) => ({ ...s, texts: s.items.map(plainInline) }));
  // 先给升级注意事项留位置，再按原顺序填满
  const picked = new Set<string>();
  const take = (filter: (s: (typeof kept)[number]) => boolean) => {
    kept.forEach((s, si) =>
      s.texts.forEach((text, ii) => {
        if (picked.size < max && text && filter(s)) picked.add(`${si}:${ii}`);
      }),
    );
  };
  take((s) => !!s.heading && PIN_SECTION.test(s.heading));
  take(() => true);

  const out: ReleaseNote[] = [];
  kept.forEach((s, si) => {
    const rows = s.texts.flatMap((text, ii) => (picked.has(`${si}:${ii}`) ? [{ kind: s.kinds[ii], text }] : []));
    if (!rows.length) return;
    if (s.heading) out.push({ kind: 'h', text: s.heading });
    out.push(...rows);
  });
  return out;
}

/**
 * 解析包含多语言区块的 GitHub Release 正文，支持三种常见写法：
 * 1. 显式注释标记：`<!-- locale:en -->` / `<!-- locale:zh-CN -->`（亦兼容 `lang:`）
 * 2. 折叠语言区块：`<details><summary>简体中文</summary>...</details>`
 * 3. 顶级语言标题：`# English` / `## 简体中文` / `## 日本語`
 * 仅存在单一语言时返回 undefined，保持原有单语言 releaseNotes 行为不变。
 */
export function releaseNotesByLocale(body: string, max = RELEASE_NOTES_MAX): Partial<Record<Locale, ReleaseNote[]>> | undefined {
  const normalized = body.replace(/\r\n?/g, '\n');
  const buckets = new Map<Locale, string[]>();
  const add = (loc: Locale, chunk: string) => {
    const trimmed = chunk.trim();
    if (!trimmed) return;
    const prev = buckets.get(loc);
    if (prev) prev.push(trimmed);
    else buckets.set(loc, [trimmed]);
  };

  // 1) 显式 <!-- locale:xx --> / <!-- lang:xx --> 标记（跳过代码块内的注释，允许标记同行后接正文）
  const markerRe = /^\s*<!--\s*(?:locale|lang)\s*:\s*([A-Za-z0-9_-]+)\s*-->(.*)$/i;
  let fence: string | null = null;
  const markerHits: Array<{ lineIndex: number; loc: Locale; rest: string }> = [];
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if (fence) {
      if (fm && fm[0] === fence[0] && fm.length >= fence.length) fence = null;
      continue;
    }
    if (fm) {
      fence = fm;
      continue;
    }
    const m = markerRe.exec(lines[i]);
    if (m) {
      const loc = parseReleaseLocale(m[1]);
      if (loc) markerHits.push({ lineIndex: i, loc, rest: m[2].trim() });
    }
  }
  if (markerHits.length > 0) {
    const prelude = lines.slice(0, markerHits[0].lineIndex).join('\n').trim();
    if (prelude) add(guessDefaultLocale(prelude), prelude);
    for (let i = 0; i < markerHits.length; i++) {
      const start = markerHits[i].lineIndex + 1;
      const end = i + 1 < markerHits.length ? markerHits[i + 1].lineIndex : lines.length;
      const bodyPart = lines.slice(start, end).join('\n');
      add(markerHits[i].loc, markerHits[i].rest ? `${markerHits[i].rest}\n${bodyPart}` : bodyPart);
    }
  } else {
    // 2) <details><summary>语言名</summary>...</details> 折叠多语言块（先把代码块替换为占位，避免把代码示例里的 <details> 误当语言块）
    let sentinel = '@@CALENDS_FENCE_';
    while (normalized.includes(sentinel)) sentinel += '_';
    const fencedBlocks: string[] = [];
    const maskedLines: string[] = [];
    let activeFence: string | null = null;
    let fenceBuf: string[] = [];
    for (const ln of lines) {
      const fm = /^\s*(`{3,}|~{3,})/.exec(ln)?.[1];
      if (activeFence) {
        fenceBuf.push(ln);
        if (fm && fm[0] === activeFence[0] && fm.length >= activeFence.length) {
          maskedLines.push(`${sentinel}${fencedBlocks.length}@@`);
          fencedBlocks.push(fenceBuf.join('\n'));
          activeFence = null;
          fenceBuf = [];
        }
        continue;
      }
      if (fm) {
        activeFence = fm;
        fenceBuf = [ln];
        continue;
      }
      maskedLines.push(ln);
    }
    if (fenceBuf.length) {
      maskedLines.push(`${sentinel}${fencedBlocks.length}@@`);
      fencedBlocks.push(fenceBuf.join('\n'));
    }
    const restoreRe = new RegExp(`${sentinel}(\\d+)@@`, 'g');
    const restoreFences = (text: string) => text.replace(restoreRe, (_, idx) => fencedBlocks[Number(idx)] ?? '');
    const detailsRe = /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
    let matchedDetails = false;
    const remainder = maskedLines.join('\n').replace(detailsRe, (full, summary: string, inner: string) => {
      const loc = parseReleaseLocale(summary);
      if (!loc) return full;
      matchedDetails = true;
      add(loc, restoreFences(inner));
      return '';
    });
    if (matchedDetails) {
      const outer = restoreFences(remainder).trim();
      if (outer) add(guessDefaultLocale(outer), outer);
    } else {
      // 3) 顶级语言标题（# / ## 语言名）
      fence = null;
      const headingHits: Array<{ lineIndex: number; loc: Locale }> = [];
      for (let i = 0; i < lines.length; i++) {
        const fm = /^\s*(`{3,}|~{3,})/.exec(lines[i])?.[1];
        if (fence) {
          if (fm && fm[0] === fence[0] && fm.length >= fence.length) fence = null;
          continue;
        }
        if (fm) {
          fence = fm;
          continue;
        }
        const h = /^\s{0,3}#{1,2}\s+(.*?)\s*#*\s*$/.exec(lines[i]);
        if (h) {
          const loc = parseReleaseLocale(h[1]);
          if (loc) headingHits.push({ lineIndex: i, loc });
        }
      }
      if (headingHits.length > 0) {
        const prelude = lines.slice(0, headingHits[0].lineIndex).join('\n').trim();
        if (prelude) add(guessDefaultLocale(prelude), prelude);
        for (let i = 0; i < headingHits.length; i++) {
          const start = headingHits[i].lineIndex + 1;
          const end = i + 1 < headingHits.length ? headingHits[i + 1].lineIndex : lines.length;
          add(headingHits[i].loc, lines.slice(start, end).join('\n'));
        }
      }
    }
  }

  if (buckets.size < 2) return undefined;
  const out: Partial<Record<Locale, ReleaseNote[]>> = {};
  for (const [loc, chunks] of buckets) {
    const parsed = releaseNotes(chunks.join('\n\n'), max);
    if (parsed.length) out[loc] = parsed;
  }
  return Object.keys(out).length >= 2 ? out : undefined;
}

/** 按用户当前语言与 fallbackChain 挑出对应的更新摘录，缺省回退到默认 notes */
export function notesForLocale(release: ReleaseInfo | undefined, loc: Locale): ReleaseNote[] | undefined {
  if (!release) return undefined;
  if (release.notesByLocale) {
    for (const candidate of fallbackChain(loc)) {
      const hit = release.notesByLocale[candidate];
      if (hit?.length) return hit;
    }
  }
  return release.notes;
}

/** 缓存读回的摘录：形状不对、超长就整段不要，不影响版本信息 */
function parseNotes(raw: unknown): ReleaseNote[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > NOTES_STORED_MAX) return undefined;
  const ok = raw.every(
    (n) =>
      n &&
      typeof n === 'object' &&
      ['h', 'p', 'li'].includes((n as ReleaseNote).kind) &&
      typeof (n as ReleaseNote).text === 'string' &&
      (n as ReleaseNote).text.length <= NOTE_TEXT_MAX,
  );
  return ok ? raw.map((n: ReleaseNote) => ({ kind: n.kind, text: n.text })) : undefined;
}

function parseNotesByLocale(raw: unknown): Partial<Record<Locale, ReleaseNote[]>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length || entries.length > LOCALES.length) return undefined;
  const out: Partial<Record<Locale, ReleaseNote[]>> = {};
  for (const [key, val] of entries) {
    if (!isLocale(key)) return undefined;
    const parsed = parseNotes(val);
    if (!parsed) return undefined;
    out[key] = parsed;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 从 GitHub releases/latest 的响应里取版本、发布页和正文摘录；草稿、预发布、非语义化标签或别处的链接一律不认 */
export function parseRelease(json: unknown): ReleaseInfo | null {
  if (!json || typeof json !== 'object') return null;
  const r = json as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown; body?: unknown; assets?: unknown };
  if (r.draft === true || r.prerelease === true) return null;
  if (typeof r.tag_name !== 'string' || typeof r.html_url !== 'string') return null;
  const v = parseVersion(r.tag_name);
  if (!v || v.pre.length) return null;
  if (!r.html_url.startsWith(`https://github.com/${RELEASE_REPO}/releases/`)) return null;
  const info: ReleaseInfo = { version: plainVersion(r.tag_name).replace(/\+.*$/, ''), url: r.html_url };
  if (typeof r.body === 'string') {
    const byLocale = releaseNotesByLocale(r.body);
    if (byLocale) {
      info.notesByLocale = byLocale;
      const fallback = byLocale.en ?? Object.values(byLocale)[0];
      if (fallback?.length) info.notes = fallback;
    } else {
      const notes = releaseNotes(r.body);
      if (notes.length) info.notes = notes;
    }
  }
  if (Array.isArray(r.assets)) {
    const names = new Set(
      r.assets.map((a) => (a && typeof a === 'object' && typeof (a as { name?: unknown }).name === 'string' ? (a as { name: string }).name : '')),
    );
    info.manifestReady = names.has('release-manifest.json') && names.has('release-manifest.json.sig');
    info.cfManifestReady = names.has('cf-release-manifest.json') && names.has('cf-release-manifest.json.sig');
  }
  return info;
}

/** 设备上缓存的检查结果：checkedAt 是最近一次尝试（成功或失败）的时间，latest 是最近一次成功读到的版本 */
export interface UpdateCache {
  checkedAt: number;
  latest?: ReleaseInfo;
}

/** 读回缓存：形状不对就当没有 */
export function parseUpdateCache(raw: string | null): UpdateCache | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as { checkedAt?: unknown; latest?: unknown };
    if (typeof j.checkedAt !== 'number' || !Number.isFinite(j.checkedAt)) return null;
    const latest = j.latest as
      { version?: unknown; url?: unknown; notes?: unknown; notesByLocale?: unknown; manifestReady?: unknown; cfManifestReady?: unknown } | undefined;
    const ok = latest && typeof latest.version === 'string' && typeof latest.url === 'string' && parseVersion(latest.version);
    if (!ok) return { checkedAt: j.checkedAt, latest: undefined };
    const info: ReleaseInfo = { version: latest.version as string, url: latest.url as string };
    const notes = parseNotes(latest.notes);
    if (notes) info.notes = notes;
    const notesByLocale = parseNotesByLocale(latest.notesByLocale);
    if (notesByLocale) info.notesByLocale = notesByLocale;
    if (typeof latest.manifestReady === 'boolean') info.manifestReady = latest.manifestReady;
    if (typeof latest.cfManifestReady === 'boolean') info.cfManifestReady = latest.cfManifestReady;
    return { checkedAt: j.checkedAt, latest: info };
  } catch {
    return null;
  }
}

/** 自动检查是否到期：从没查过、已满间隔，或记录的时间在未来（设备时钟被调过）时到期 */
export function autoCheckDue(cache: UpdateCache | null, now: number, interval = UPDATE_CHECK_INTERVAL, current?: string): boolean {
  if (!cache) return true;
  // 刚升级过：缓存里的「最新版」比正在运行的还旧，多半是升级前查的，按设置页的短间隔重查；
  // 不直接放行，GitHub 的 latest 落后于运行版本（先部署后建 Release、自改版本号）时会每次都请求、耗尽限额
  if (current && cache.latest && isNewer(current, cache.latest.version)) interval = Math.min(interval, SETTINGS_CHECK_INTERVAL);
  return now - cache.checkedAt >= interval || cache.checkedAt > now;
}

/** 一次检查后的新缓存：失败只记尝试时间，保留上次读到的版本 */
export function nextUpdateCache(prev: UpdateCache | null, now: number, latest: ReleaseInfo | null): UpdateCache {
  return { checkedAt: now, latest: latest ?? prev?.latest };
}
