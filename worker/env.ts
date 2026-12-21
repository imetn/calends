import type { UpdateStateRecord } from '../shared/update.ts';

export interface UpdaterBinding {
  read(): { autoUpdate: boolean; state: UpdateStateRecord | null };
  requestUpgrade(targetVersion: string): { requestId: string; state: UpdateStateRecord };
  setAutoUpdate(enabled: boolean): Promise<boolean>;
}

export interface EmailBindingAttachment {
  /** Base64 编码的附件字节 */
  content: string;
  filename: string;
  type: string;
  disposition: 'inline' | 'attachment';
  /** 内联图片对应的 Content-ID（不含尖括号） */
  contentId?: string;
}

export interface EmailBinding {
  /** 发信通道类型：Docker SMTP 适配器标记为 'smtp'，Cloudflare 绑定缺省视为 'cloudflare' */
  kind?: 'cloudflare' | 'smtp';
  /** 仅声明支持内联附件的绑定会收到 CID 改写后的 HTML 与附件列表，保持现有 Cloudflare 绑定行为不变 */
  supportsInlineAttachments?: boolean;
  send(msg: {
    from: { email: string; name?: string } | string;
    to: string | string[];
    subject: string;
    text: string;
    html: string;
    attachments?: readonly EmailBindingAttachment[];
  }): Promise<unknown>;
}

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** 文件中心的对象存储：Cloudflare 为 R2 绑定，Docker 为数据目录里的同接口实现；没有时文件功能不可用 */
  FILES?: R2Bucket;
  /** 文件总量上限（MB），缺省 300 */
  FILES_LIMIT_MB?: string;
  /** Cloudflare Email Sending 或 Docker SMTP 适配器；不配置时邮件渠道不可用，其他渠道照常 */
  EMAIL?: EmailBinding;
  /** Docker SMTP 环境变量配置有误时的脱敏诊断信息（绝不含密码） */
  EMAIL_ERROR?: string;
  /** 站点地址（提醒里的链接）；不配置时用访问后台时记下的地址 */
  SITE_URL?: string;
  /** 精选插件目录（可选）：https 地址与 Ed25519 公钥（64 位十六进制原始公钥或 base64 SPKI），两项都配才生效 */
  PLUGIN_REGISTRY_URL?: string;
  PLUGIN_REGISTRY_PUBLIC_KEY?: string;
  /** 官方签名精选目录与社区索引（可选）：缺省用内置地址，Docker 与 install.sh 经 entrypoint 透传 */
  PLUGIN_OFFICIAL_REGISTRY_URL?: string;
  PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY?: string;
  PLUGIN_COMMUNITY_INDEX_URL?: string;
  /** 社区索引的 Ed25519 公钥（可选）：配了就验签，验不过整份拒收 */
  PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY?: string;
  /** 可选：GitHub 令牌，只用于社区发现的实时兜底查询；绝不下发浏览器 */
  GITHUB_TOKEN?: string;
  BASE_PATH?: string;
  /** 运行方式：install.sh 安装为 installer，其他 Node 安装（含 Docker）为 node；不设即 Cloudflare。只用来给出升级方法 */
  RUNTIME?: string;
  /** 服务端构建版本号（Docker/Node 入口注入，缺省从 package.json 读取） */
  APP_VERSION?: string;
  /** 仅当宿主机独立更新器已配置时由 entrypoint 注入；绝不暴露给 MCP 或公开页 */
  UPDATER?: UpdaterBinding;
  /** 可选：通过 wrangler secret put CF_UPDATE_API_TOKEN 注入的 Cloudflare 更新令牌，优先使用且绝不写入 D1 */
  CF_UPDATE_API_TOKEN?: string;
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  /** 旧版：口令直接放在密钥里；第一次登录成功后会转存为哈希，之后可以删除 */
  OWNER_PASSCODE?: string;
  /** 首次设置密码时需要提供的一次性令牌（wrangler secret put SETUP_TOKEN） */
  SETUP_TOKEN?: string;
  /** 换过域名时填旧域名（逗号分隔）：在这些域名上打开页面会 301 到 SITE_URL；接口、MCP、日历订阅照常可用，已有的订阅和客户端不受影响 */
  OLD_HOSTS?: string;
  /** 设为 0 关闭匿名使用统计（设置页的开关随之不可打开）；DO_NOT_TRACK=1 效果相同 */
  CALENDS_TELEMETRY?: string;
  DO_NOT_TRACK?: string;
  /** 关闭设置页的 App 推荐，已有设备仍可管理，令牌与配对接口不变 */
  CALENDS_APP_PROMO?: string | boolean;
  /** 仅本地：.dev.vars 设为 1 时跳过登录（不要在线上配置） */
  DEV_BYPASS_AUTH?: string;
}
