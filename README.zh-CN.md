<p align="center">
  <img src="app/public/icons/logo.svg" width="96" height="96" alt="Calends" />
</p>

<h1 align="center">Calends · 订阅账本</h1>

<p align="center">
  在自己的服务器上记录订阅扣款、合租收款与预付余额。
</p>

<p align="center">
  <a href="https://calends.date">官网</a> ·
  <a href="https://demo.calends.date">在线演示</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#ai-与-mcp">AI 与 MCP</a> ·
  <a href="README.md">English</a> ·
  <a href="README.tr.md">Türkçe</a>
</p>

<p align="center">
  <img src="docs/screenshots/overview.zh-CN.png" alt="Calends 概览" width="49%" />
  <img src="docs/screenshots/timeline.zh-CN.png" alt="Calends 订阅时间轴：计费时段、套餐变更与支付方式" width="49%" />
</p>
<p align="center"><sub>概览与订阅时间轴 · 虚构演示数据</sub></p>

---

## 计费与付款记录

花了多少、何时续费、谁还没付钱——Calends 把个人订阅、合租分摊和预付余额记在同一本单用户私密账本里，也支持按需开启只读公开页和 MCP 接入。

- **灵活的计费周期**：月付、年付、自定义周期和买断，支持独立于扣款的合同期与续约提醒，以及试用、首期优惠、赠送时长、暂停、后付费、账单与缴费分开记、提前扣款与取消截止日。
- **业务数据**：自定义任意单位的本期用量或累计读数，可跨订阅共用同一份数据，在详情指标、对齐走势图与扣款记录中查看。
- **订阅历程**：保留调价、换套餐、换区、断订和重叠时段，升级时可抵扣旧套餐剩余，查看累计支出、实际月均费用与每笔扣款。
- **转让收付与拆分付款**：二手买入、卖出计入净成本，一笔扣款可由多个支付方式共同支付。
- **多币种记账**：历史扣款使用当日汇率，未来支出使用当前汇率，可切换显示币种。
- **余额与合租分摊**：管理预付余额和礼品卡，估算余额还能用多久，记录替朋友代付的费用。合租支持生效日收款规则、成员自定义收费、按期记账（可跳期收款、预收与免收）、逾期追踪与退出退款；成员弹窗以按月网格展示各期，点格查看收款，支持预收与免收；人员可设置私密头像、自选颜色和每辆车的独立成员账号。
- **报告与日历**：支出趋势、可切换立体柱的逐日热力图、现金与权责对比、资金流向、地区与分类画像、预付价值、退订节省、订阅体检和可分享的年度回顾；支持月历、年历与私密 ICS 订阅。
- **拼音搜索**：订阅列表、全局搜索和选择器支持中文全拼、首字母与混合拼音匹配。
- **附带权益与转卖回血**：记录配额、API 额度、折扣券等非订阅权益，支持一键开通为关联订阅或两阶段优惠转全价，并记录转卖实收现金以核算真实净花费与净赚。
- **续费提醒**：邮件、Telegram、飞书、钉钉、企业微信、Slack、Discord、Bark、ntfy、Server酱与自定义 Webhook。
- **AI 接入**：通过支持 MCP 助手查询和修改账本，令牌可限制权限，写入前可预览。
- **文件中心**：保存发票、收据和合同，关联订阅扣款或合同期，预览图片与 PDF，完整备份可连文件一起导出。
- **外部账本导入**：可在浏览器内预览并导入 Wallos 等外部账本的 CSV、ZIP 备份与数据库文件。
- **公开页编辑器**：在网格画布中排列组件，自定义只读公开页的页头。
- **自动加密备份**：备份到 S3 兼容存储或 WebDAV，支持口令加密、滚动保留，恢复或替换账本前先备份当前数据。
- **存储与访问**：密码与 Passkey 登录、设备远程下线、可选的服务端脱敏公开页、JSON 备份恢复和 CSV 导入导出，支持 14 种语言，另有澳大利亚英语地区格式。

## 快速开始

想先看看，可以试用[在线演示](https://demo.calends.date)。

### Cloudflare

[一键部署到 Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/imetn/calends)，给 Worker 添加一个足够长的随机密钥 `SETUP_TOKEN`，然后打开它的地址，输入令牌并设置密码。从源码部署见 [Cloudflare 指南](docs/self-hosting.zh-CN.md#从源码部署-cloudflare)。

### Docker

```bash
curl -fsSL https://raw.githubusercontent.com/imetn/calends/main/docker/compose.prebuilt.yml -o compose.yml
docker compose up -d
docker compose logs calends
```

打开 `http://localhost:8787/`，输入日志中的初始化令牌并设置密码。

### 一键部署

Debian 或 Ubuntu（systemd）：

```bash
curl -fsSL https://calends.date/install.sh | sudo bash
```

Calends 会在 `127.0.0.1:8787` 启动，反向代理由你自己配置。重复运行同一条命令即可升级。

升级、HTTPS、配置项和其他部署方式见[自托管指南](docs/self-hosting.zh-CN.md)。

## AI 与 MCP

你可以问「下周有什么要续费」「今年一共花了多少」，也可以说「Netflix 从今天起涨到 17.99 美元」。Calends 在 `/mcp` 提供无状态的 [MCP](https://modelcontextprotocol.io) 接口，使用 Streamable HTTP，内置 43 个工具。

在 Calends 的「连接」页（`/connect`）创建只读或读写令牌，再接入客户端。浏览器打开 `/mcp` 会跳转到此页；MCP 客户端使用 `/mcp` 接口：

**Claude Code**

```bash
claude mcp add --transport http calends https://你的域名/mcp --header "Authorization: Bearer <令牌>"
```

**Codex**

```bash
export CALENDS_TOKEN='<令牌>'
codex mcp add calends --url https://你的域名/mcp --bearer-token-env-var CALENDS_TOKEN
```

启动 Codex 的环境中需要保留 `CALENDS_TOKEN`。工具涵盖订阅、支出、趋势、应收款和体检，也能修改价格、套餐、状态与付款记录。所有写操作都支持 `dry_run` 预览；可在设置中关闭 AI 连接。

内置助手支持 DeepSeek、OpenAI、Anthropic、Gemini、Ollama 等供应商预设，也可填写自定义 OpenAI 或 Anthropic 兼容地址。

## 插件

主题、翻译、卡片、独立页面与远程钩子都可以作为沙箱插件添加。见[插件开发手册](docs/plugins.zh-CN.md)与 [`@calends/plugin-sdk`](packages/plugin-sdk/README.md)。

## 隐私

Calends 每天向 [telemetry.calends.date](https://telemetry.calends.date) 发送一次匿名使用统计：随机生成的安装 ID、版本号、运行方式（Cloudflare、Docker/Node 或一键安装）、界面语言，以及每天打开应用、打开各页面、助手消息和 MCP 工具调用的次数。不发送订阅名称、价格、付款、备注、账号信息或任何输入内容。统计由你自己的服务器发送，浏览器只把页面打开次数交给它。

可在「设置 → 匿名使用统计」关闭；部署时设置 `CALENDS_TELEMETRY=0`（或 `DO_NOT_TRACK=1`）会强制关闭并隐藏整个统计分组。开发环境从不发送。

## 参与贡献

欢迎提交问题、改进翻译或发起 Pull Request。本地开发、检查命令与贡献约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

修改子系统前，请先阅读[AGENTS.md](AGENTS.md)、[架构说明](ARCHITECTURE.md)和[代码规范](docs/code-standards.md)。

技术栈为 React 19、Vite、HeroUI / React Aria、shadcn/ui，以及 Cloudflare Workers + D1（SQLite）。计费、汇率等领域逻辑位于 `shared/`，由浏览器和 Worker 共用。

翻译位于 `shared/locales/<locale>/<namespace>.json`，以英文和简体中文为源语言。

## 名字由来

Calends 是罗马历每个月的第一天，那天结清账目、收回欠款；英文的 calendar（日历）就由它而来。

## 许可

Calends 以 MIT 许可开源，详见 [LICENSE](LICENSE)。你可以使用、修改和分发它，包括用于商业用途，但须在软件副本或实质性部分中保留版权与许可声明。如果你 Fork Calends，请使用独立的项目名称，并注明 Calends 是上游来源，让用户能够区分你的版本与本项目。

西文与数字使用小米 [MiSans Latin](https://hyperos.mi.com/font/zh/) 字体，未经修改地随附于 `app/public/fonts/`，遵循 [MiSans 字体许可协议](https://hyperos.mi.com/font/zh/download/)；该字体不属于 MIT 许可范围，不得修改或单独分发。代码与编号使用 [Geist Mono](https://github.com/vercel/geist-font)，随附于同一目录，遵循 [SIL 开放字体许可 1.1](app/public/fonts/GeistMono-OFL.txt)。
