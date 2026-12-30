<p align="center">
  <img src="app/public/icons/logo.svg" width="96" height="96" alt="Calends" />
</p>

<h1 align="center">Calends</h1>

<p align="center">
  跑在自己服务器上的订阅与合租账本：多区汇率、拼车按期催收、预付卡与积分续航、一句话 AI 记账。
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="README.en.md">English</a> | <a href="README.tr.md">Türkçe</a>
</p>

<p align="center">
  <a href="https://calends.date">官网</a> |
  <a href="https://demo.calends.date">在线演示（免登录）</a> |
  <a href="https://docs.calends.date">使用文档</a> |
  <a href="#快速开始">快速开始</a> |
  <a href="#ai-与-mcp">AI 与 MCP</a>
</p>

<p align="center">
  <img src="docs/screenshots/overview.zh-CN.png" alt="Calends 概览" width="50.89%" align="top" />
  <img src="docs/screenshots/timeline.zh-CN.png" alt="Calends 订阅时间轴：计费时段、套餐变更与支付方式" width="46.11%" align="top" />
</p>
<p align="center"><sub>概览与订阅时间轴 — 图中均为虚构演示数据</sub></p>

---

## 能解决什么问题

- **多区与多币种混订**：美区、土区、尼区、日区混着订也能算清总账。历史扣款锁定当日汇率，未来续费按实时汇率预估，随时切换人民币或任意本位币查看；缺失汇率如实留空，绝不当成 0 糊弄总账。
- **合租拼车与替人代付**：车头可按生效日调整收款规则，成员支持单独定价、跳期收款、预收、免收与中途退车退费，按月网格一眼看清谁还没交钱；人员支持私密头像、自选颜色与每辆车独立账号。替朋友代付单独记账，不混入个人开销。
- **预付卡、积分点数、兜底扣款与手续费**：追踪 App Store / Google Play 余额、礼品卡、预付卡（U 卡）、积分点数与手机话费的余额续航；支持单笔账单多卡组合分摊（如话费余额 + 信用卡合付）、余额耗尽自动切到兜底银行卡，以及外币百分比 + 固定手续费预估，见底前主动提醒。
- **不改历史的订阅时间轴**：区分当前生效价与排期调价，支持主副套餐捆绑（关联子权益）；涨价、换套餐、换区、暂停、断订重开、升级折抵旧套餐余额、二手买入卖出转让、附带权益（配额 / API 额度 / 礼券）与转卖回血全按时间轴分段留存，改现在的套餐绝不覆盖过去花过的钱。
- **贴合真实账单的计费规则**：月付、年付、自定义周期与买断，支持试用、首期特惠、赠送时长、后付费、账单与缴费分开记（水电宽带 / 物业费）、手动续订（到期只提醒不假扣）、提前扣款、取消截止日，以及跨订阅共享的自定义用量读数。
- **报告、日历与 11 种提醒渠道**：支出趋势、逐日热力图（可选 3D 柱）、现金与权责对比、资金流向桑基图、地区分布、订阅体检与可分享的年度回顾；提供私密 ICS 日历订阅，支持邮件（Docker / Node 原生直连 SMTP 与内联图标 HTML 邮件）、Telegram、飞书、钉钉、企业微信、Slack、Discord、Bark、ntfy、Server酱与自定义 Webhook。
- **一句话 AI 记账与 43 个 MCP 工具**：内置支持 DeepSeek、OpenAI、Anthropic、Gemini、Ollama 等供应商的对话助手，支持多会话独立对话、逐项与批量修改草稿确认卡、富组件卡片预览及调用插件动作（所有写入点确认才落库）；同时在 `/mcp` 提供无状态 Streamable HTTP 接口（OAuth 2.1 授权、只读 / 读写令牌、MCP Apps 富组件与 Skills），直接接入 Claude Code、Codex、Cursor。
- **票据存档、加密备份、客户端同步与一键回滚更新**：发票、收据、合同与扣款或合租收款关联存档（支持图片与 PDF 预览）；支持 Passkey 通行密钥登录与远程设备登出、Calends 移动客户端扫码直连自建服务器实时同步（独立仅同步令牌）、浏览器内导入 Wallos 等外部账本、S3 / WebDAV 客户端口令加密自动备份、可视化网格编排且服务端白名单脱敏的只读公开页、沙箱插件扩展，以及 Cloudflare Workers / Docker / systemd 应用内签名校验一键更新、自动更新与一键回滚。支持 14 种语言与中文全拼 / 首字母搜索。

## 快速开始

想先体验？直接打开[**在线演示**](https://demo.calends.date)（虚构数据，免登录随便点）。

### Cloudflare

[一键部署到 Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/imetn/calends)，给 Worker 添加一个足够长的随机密钥 `SETUP_TOKEN`，然后打开它的地址，输入令牌并设置密码。从源码部署见 [Cloudflare 指南](docs/self-hosting.zh-CN.md#从源码部署-cloudflare)。

### Docker

```bash
curl -fsSL https://raw.githubusercontent.com/imetn/calends/main/docker/compose.prebuilt.yml -o compose.yml
docker compose up -d
docker compose logs calends
```

打开 `http://localhost:8787/`，输入日志中的初始化令牌并设置密码。

### 一键部署（Debian / Ubuntu）

```bash
curl -fsSL https://calends.date/install.sh | sudo bash
```

Calends 会在 `127.0.0.1:8787` 启动，反向代理由你自己配置。升级与回滚可在「设置 → 通用」一键完成，或重复运行同一条命令。

升级、HTTPS、配置项和其他部署方式见[自托管指南](docs/self-hosting.zh-CN.md)。

### 让 AI 帮你装

把下面这段复制给能在你电脑上运行命令的 AI 助手（如 Claude Code 或 Codex）：

```text
帮我部署 Calends（https://github.com/imetn/calends），一个可自托管的订阅账本：
1. 先问我部署到 Cloudflare Workers 还是 Docker，再读仓库 README.md 和 docs/self-hosting.zh-CN.md 按步骤完成部署。
2. 部署完只告诉我访问地址和查看初始化令牌的方法，等我在页面里自己设好密码；不要让我把密码或令牌贴进聊天。
3. 在「连接」页（/connect）引导我完成 MCP 接入（OAuth 或读写令牌）。
4. 接入后如果需要我从邮箱整理订阅，先找出所有付款收据和续费通知（名称、价格、币种、周期、开始日期、支付方式），每条先用 dry_run 给我确认，再写入账本。
```

## AI 与 MCP

你可以直接问「下周有什么要续费」「今年一共花了多少」，也可以说「Netflix 从今天起涨到 17.99 美元」。Calends 在 `/mcp` 提供无状态的 [MCP](https://modelcontextprotocol.io) 接口（Streamable HTTP），内置 **43 个工具**（18 个只读、25 个写入）。

在 Calends 的「连接」页（`/connect`）使用 OAuth 2.1 或创建只读 / 读写令牌接入客户端。浏览器打开 `/mcp` 会跳转到此页；MCP 客户端直接连接 `/mcp` 接口：

**Claude Code**

```bash
claude mcp add --transport http calends https://你的域名/mcp --header "Authorization: Bearer <令牌>"
```

**Codex**

```bash
export CALENDS_TOKEN='<令牌>'
codex mcp add calends --url https://你的域名/mcp --bearer-token-env-var CALENDS_TOKEN
```

启动 Codex 的环境中需要保留 `CALENDS_TOKEN`。所有写操作都支持 `dry_run` 预览，内置助手的所有写入更会强制弹出确认卡；不需要时可在设置中关闭 AI 连接。

内置助手支持 DeepSeek、OpenAI、Anthropic、Gemini、Ollama 等供应商预设，也可填写自定义 OpenAI 或 Anthropic 兼容地址。

## 插件

内置官方与第三方插件市场，支持主题、翻译、宿主原生渲染卡片与月历、订阅详情插槽、独立页面及远程钩子；插件写入统一走版本校验与确认卡，声明的动作也可由内置 AI 助手与 MCP 自动发现并调用。见[插件开发手册](docs/plugins.zh-CN.md)与 [`@calends/plugin-sdk`](packages/plugin-sdk/README.md)。

## 隐私

Calends 每天向 [telemetry.calends.date](https://telemetry.calends.date) 发送一次匿名使用统计：随机生成的安装 ID、版本号、运行方式（Cloudflare、Docker/Node 或一键安装）、界面语言，以及每天打开应用、打开各页面、助手消息和 MCP 工具调用的次数。绝不发送订阅名称、价格、付款、备注、账号信息或任何输入内容。统计由你自己的服务器发送，浏览器只把页面打开次数交给它。

可在「设置 → 匿名使用统计」关闭；部署时设置 `CALENDS_TELEMETRY=0`（或 `DO_NOT_TRACK=1`）会强制关闭并隐藏整个统计分组。开发环境从不发送。

## 参与贡献

欢迎提交问题、改进翻译或发起 Pull Request。本地开发、检查命令与贡献约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

修改子系统前可参考 [ARCHITECTURE.md](ARCHITECTURE.md) 与 [docs/code-standards.md](docs/code-standards.md)。编码助手入口为 [AGENTS.md](AGENTS.md)（`CLAUDE.md` 自动引入同一份文件）。

技术栈为 React 19、Vite、HeroUI / React Aria、shadcn/ui，以及 Cloudflare Workers + D1（SQLite）。计费、汇率等领域逻辑位于 `shared/`，由浏览器和 Worker 共用。

翻译位于 `shared/locales/<locale>/<namespace>.json`，以英文和简体中文为源语言。

## 名字由来

Calends 是罗马历每个月的第一天，那天结清账目、收回欠款；英文的 calendar（日历）就由它而来。

## 许可

Calends 以 MIT 许可开源，详见 [LICENSE](LICENSE)。你可以使用、修改和分发它，包括用于商业用途，但须在软件副本或实质性部分中保留版权与许可声明。如果你 Fork Calends，请使用独立的项目名称，并注明 Calends 是上游来源，让用户能够区分你的版本与本项目。

西文与数字使用小米 [MiSans Latin](https://hyperos.mi.com/font/zh/) 字体，未经修改地随附于 `app/public/fonts/`，遵循 [MiSans 字体许可协议](https://hyperos.mi.com/font/zh/download/)；该字体不属于 MIT 许可范围，不得修改或单独分发。
