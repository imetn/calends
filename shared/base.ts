/** 统一的部署前缀：空串表示根目录，按完整路径段匹配。 */
export const normalizeBasePath = (value = '') =>
  (typeof value === 'string' ? value : '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/^(.+)$/, '/$1');

/** 站内绝对路径加前缀；外链、data URL、emoji 与已经带前缀的路径保持原样。 */
export function withBase(path: string, basePath = ''): string {
  const prefix = normalizeBasePath(basePath);
  if (!prefix || !path.startsWith('/') || path.startsWith('//')) return path;
  if (path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`) || path.startsWith(`${prefix}#`)) return path;
  return `${prefix}${path}`;
}

export function stripBase(path: string, basePath = ''): string {
  const prefix = normalizeBasePath(basePath);
  return prefix && (path === prefix || path.startsWith(`${prefix}/`)) ? path.slice(prefix.length) || '/' : path;
}

/** 校验站点地址：仅接受无凭据、无查询参数、无片段、无空白的 http/https 绝对地址 */
export function isValidSiteUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 500 || /\s|\\/.test(value) || !/^https?:\/\/[^/]/i.test(value)) return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname) && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/** SITE_URL 可以只写域名，也可以已包含前缀；始终只加一次。 */
export function siteUrl(value: string, basePath = ''): string {
  const site = (typeof value === 'string' ? value : '').replace(/^https?:\/\//i, (m) => m.toLowerCase()).replace(/\/+$/, '');
  const prefix = normalizeBasePath(basePath);
  return prefix && !site.endsWith(prefix) ? `${site}${prefix}` : site;
}
