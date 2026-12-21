// 页面响应头：防跨来源嵌入，并以 Report-Only 先试运行全站内容安全策略（只上报不拦截），确认零误伤后再切换强制。
// 也导出插件沙箱页的策略构造器，引导页与独立沙箱页复用同一份规则。

/**
 * app/index.html 里首屏防闪烁内联脚本的 SHA-256（base64）。改了那段脚本必须同步这里，
 * scripts/plugin-boundary.test.mjs 会读页面重新计算并比对。
 */
export const INLINE_SCRIPT_HASHES = ['sha256-xsD3RS/wZkt8Pr2aWP69HOmgXZPefenGuNDwIS9vpfk='] as const;

const join = (d: Record<string, string[]>) =>
  Object.entries(d)
    .map(([k, v]) => [k, ...v].join(' '))
    .join('; ');

/** 全站页面的内容安全策略（当前只以 Report-Only 下发） */
export function appCsp(): string {
  return join({
    'default-src': ["'self'"],
    'script-src': ["'self'", ...INLINE_SCRIPT_HASHES.map((h) => `'${h}'`), "'wasm-unsafe-eval'"],
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
    'img-src': ["'self'", 'https:', 'data:', 'blob:'],
    'connect-src': ["'self'", 'https://fonts.googleapis.com', 'https://fonts.gstatic.com', 'https://api.github.com', 'https://itunes.apple.com'],
    'worker-src': ["'self'", 'blob:'],
    'frame-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'frame-ancestors': ["'self'"],
  });
}

/**
 * 插件计算沙箱的引导页：放进 sandbox="allow-scripts" 的 iframe（不透明来源），只跑宿主自写的内联引导脚本，
 * 由它用 blob: 地址启动 Web Worker；不许联网、不许再嵌页面、不许提交表单。
 */
export function sandboxBootCsp(): string {
  return join({
    sandbox: ['allow-scripts'],
    'default-src': ["'none'"],
    'script-src': ["'unsafe-inline'"],
    'worker-src': ['blob:', 'data:'],
    'connect-src': ["'none'"],
    'frame-ancestors': ["'self'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
  });
}

/**
 * 第三级 Worker 宿主页（/api/plugins/worker-host）：不带 sandbox（WebKit 在沙箱帧里拒绝一切 Worker），
 * 其余锁死：只许宿主自写的内联脚本与 data: Worker，不许联网、不许嵌入别的来源、不许改 base 与提交表单。
 */
export function workerHostCsp(): string {
  return "default-src 'none'; script-src 'unsafe-inline'; worker-src data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
}

/** 插件独立页面（nav.page）：同样是不透明来源，只放内联脚本与样式、内嵌图片，不许联网 */
export function sandboxPageCsp(): string {
  return join({
    sandbox: ['allow-scripts'],
    'default-src': ["'none'"],
    'script-src': ["'unsafe-inline'", 'blob:'],
    'style-src': ["'unsafe-inline'"],
    'img-src': ['data:', 'blob:'],
    'font-src': ['data:'],
    'worker-src': ['blob:'],
    'connect-src': ["'none'"],
    'frame-ancestors': ["'self'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
  });
}

/**
 * 页面不许被别的来源嵌进 iframe（防点击劫持授权确认页）；同源仍可嵌，公开页编辑器的预览靠它。
 * 只处理 text/html：sw.js、接口与静态资源原样返回。
 */
export function applyHtmlSecurityHeaders(res: Response): Response {
  if (!res.headers.get('content-type')?.includes('text/html')) return res;
  const headers = new Headers(res.headers);
  // 强制部分只放已确认零误伤的两条：防被别的来源嵌入，以及子帧只能加载同源（插件引导页），封堵子帧自导航外传；其余仍 Report-Only 观察
  headers.set('content-security-policy', "frame-ancestors 'self'; frame-src 'self'");
  headers.set('x-frame-options', 'SAMEORIGIN');
  headers.set('content-security-policy-report-only', appCsp());
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
