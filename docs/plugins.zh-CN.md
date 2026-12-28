# Calends 插件开发手册

[← README](../README.zh-CN.md) | [English](plugins.md) | [`@calends/plugin-sdk`](../packages/plugin-sdk/README.md)

本手册对应插件 API `^1.0`。文中每个数字都取自宿主源码：契约在 [`shared/plugin-contract.ts`](../shared/plugin-contract.ts)，数据投影在 [`shared/plugin-mask.ts`](../shared/plugin-mask.ts)，界面节点在 [`shared/plugin-ui.ts`](../shared/plugin-ui.ts)，服务端在 [`worker/plugins/`](../worker/plugins/)，宿主端在 [`app/src/plugins/`](../app/src/plugins/)。手册与代码不一致时以代码为准，欢迎提 issue。

插件从不直接改核心账本。它只读脱敏投影，把自己的数据存进插件存储；要改账本，只能提交提案，由用户在宿主确认卡上逐笔确认。三种部署方式（`install.sh`（systemd）、Docker、Cloudflare Workers）规则完全一致。

## 1. 快速上手与选择档位

| 你想做的                                                               | 档位   | 运行位置                                            | 扩展点                                                                                                      |
| ---------------------------------------------------------------------- | ------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 换配色、加翻译、补充服务预设、把提醒发到聊天软件                       | Tier 1 | 只在宿主内，不含插件代码                            | `themes`、`locales`、`catalogs`、`webhooks`                                                                 |
| 算一张卡片、给编辑器加一节、做带自有数据的页面与详情区块、提交改账提案 | Tier 2 | 沙箱 Worker，`connect-src 'none'`                   | `cards`、`editorSections`、`surfaces`、`actions`、`collections`、提案                                       |
| 提供汇率、通知渠道、备份位置、导入解析或事件投递                       | Tier 3 | 你自己的 HTTPS 服务器，由宿主发起带 HMAC 签名的请求 | `remote.fxProvider`、`remote.notifyChannel`、`remote.backupStore`、`remote.importerParser`、`remote.outbox` |

能用低档就别用高档。Tier 1 不能读数据、不能写入、不能运行代码。Tier 2 只能读到 `capabilities.data` 授权的内容，且不能联网。Tier 3 与你的服务器通信，每个端点的主机都必须列在 `capabilities.egress` 里。

使用 `remote.outbox` 时，可以[模拟响应丢失](../examples/plugins/outbox-report/README.md)，验证重复投递不会多生成一份报表。

### 五分钟上手（Tier 2 页面）

页面是一种**界面（surface）**：`main.js` 用宿主节点描述它，由 Calends 用自己的组件画出来。插件代码没有 DOM、HTML 和 CSS。

1. 建一个目录，写 `main.js`：

   ```js
   calends.surface('main', {
     load: async () => ({ subs: (await calends.getData()).subscriptions || [] }),
     render: ({ data, t }) =>
       ui.Page({ title: t('title') }, [
         data.subs.length
           ? ui.Group(
               {},
               data.subs.map((s) =>
                 ui.Cell({ label: { template: '{name}', vars: { name: ui.SubName({ id: s.id }) } } }, [ui.Money({ value: s.price, currency: s.currency })]),
               ),
             )
           : ui.Empty({ title: t('empty'), kind: 'subscriptions' }),
       ]),
   });
   ```

2. 写 `strings/en.json`：

   ```json
   { "title": "Hello", "empty": "No subscriptions yet" }
   ```

3. 在旁边写 `bundle.json`，哈希先留空：

   ```json
   {
     "manifest": {
       "id": "dev.example.hello",
       "name": "Hello",
       "version": "0.1.0",
       "api": "^1.0",
       "tier": 2,
       "capabilities": { "data": ["subscriptions:summary"], "contexts": ["app"] },
       "contributes": { "surfaces": [{ "id": "main", "slot": "nav.page", "title": "Hello", "icon": "list" }] },
       "main": "main.js",
       "strings": { "en": "strings/en.json" },
       "assets": { "main.js": "", "strings/en.json": "" }
     }
   }
   ```

4. 用[打包脚本](#生成-bundlejson)填哈希、嵌入文件，然后在**设置、插件、从文件安装**里选 `bundle.json`。看过权限卡后安装，页面出现在侧边栏的**插件**下。
5. 改完重新跑脚本，装同一个版本即可：本地文件确认后可以重装（见[本地迭代](#用-allowreinstall-做本地迭代)）。

[`examples/plugins/component-gallery`](../examples/plugins/component-gallery/) 画出了每一种节点；[`resource-ledger`](../examples/plugins/resource-ledger/) 是带集合、表单、批量写入和提案的完整参考。

## 2. 清单参考与 1.x 兼容承诺

### 顶层字段

| 字段           | 规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | `^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$`，不含 `..`。保留 ID（`calends`、`core`、`api`、`public`、`catalog`、`install`、`entity`、`rev` 等）与前缀 `calends.`、`core.`、`builtin.`、`official.`、`system.`、`admin.` 一律拒绝。推荐用反向域名，如 `dev.yourname.tool`                                                                                                                                                                                                          |
| `name`         | 1 到 60 个字符，不含控制字符、Bidi 方向字符与零宽字符                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `version`      | 严格 SemVer 2.0.0，见下文                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `api`          | 与宿主 API `1.0` 兼容的 caret 或精确写法：`^1`、`^1.0`、`^1.0.0`、`1.0`、`1.0.0`。`>=`、`~`、`*`、`\|\|` 一律拒绝                                                                                                                                                                                                                                                                                                                                                          |
| `tier`         | `1`、`2` 或 `3`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `description`  | 可选，最多 280 个字符                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `author`       | 可选，最多 60 个字符                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `homepage`     | 可选，公网 `https://` 地址                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `icon`         | 可选，插件图标：从宿主内置白名单 `PLUGIN_ICONS` 中选择（`chart`、`cal`、`list`、`wallet`、`coins`、`receipt`、`file`、`folder`、`bell`、`leaf`、`globe`、`link`、`users`、`swap`、`shapes`、`chart-pie`、`waves`、`import`、`layers`、`sliders`、`tag`、`wrench`），或指向 `assets` 中的随包 `.svg` 文件（≤ 16 KiB，严格以 `<img>` 配合 `sandbox` CSP 隔离展示，拒绝远程图片地址与脚本标签）。无其余资源的纯 Tier 1 插件推荐用内置图标，便于备份恢复到新实例时无需重装资源 |
| `capabilities` | `{ data, writes, contexts, egress }`，见下文。省略即不读数据、不写入、`contexts: ['app']`、不出站                                                                                                                                                                                                                                                                                                                                                                          |
| `contributes`  | 至少一项贡献                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `main`         | 卡片与界面的脚本：`assets` 里的一个 `.js` 路径。声明了 `surfaces` 或 `cards` 时必填                                                                                                                                                                                                                                                                                                                                                                                        |
| `assets`       | 最多 32 项，路径到小写 SHA-256 十六进制。路径最多 4 段，不含 `..`、`%`、`\`，不以 `/` 开头。类型只认 `js`、`css`、`html`、`json`、`svg`                                                                                                                                                                                                                                                                                                                                    |
| `strings`      | 可选，语言到 `.json` 资源，见[语言](#语言)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config`       | 可选，插件设置的 JSON Schema（`type: 'object'`），不得声明宿主保留键                                                                                                                                                                                                                                                                                                                                                                                                       |

顶层、能力、贡献、集合、主题与 Schema 里的未知键一律拒绝，不会被忽略。

### 能力

| 键         | 取值                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`     | `overview:summary`、`subscriptions:summary`、`subscriptions:charges`、`methods:summary`、`fx:rates`、`public:projected`、`people:summary`、`share:summary`、`share:collections` |
| `writes`   | `plugin:kv`、`plugin:entity`、`plugin:records`、`proposal:write`                                                                                                                |
| `contexts` | `app`、`public`、`cron`                                                                                                                                                         |
| `egress`   | 最多 16 个精确的 `https://host`：小写，不带路径、端口、通配符，不是 IP 字面量、`localhost` 或内网后缀（`.local`、`.internal`、`.lan`、`.home`、`.arpa`）                        |

档位规则：Tier 1 不得声明 `data` 与 `writes`，只有声明了 Webhook 时才可声明 `egress`。`contributes.remote` 只许 Tier 3，且每个端点主机都要在 `egress` 里。写死固定地址的 Webhook，其 origin 也必须在 `egress` 里。声明 `collections` 必须同时有 `writes: ['plugin:records']`。`public.widget` 卡片要求 `contexts` 含 `public`。只声明 `public` 上下文的插件只能申请 `public:projected`；`people:summary`、`share:summary` 与 `share:collections` 必须声明 `app` 上下文。

### 贡献项与上限

| 键               | 上限 | 说明                                                                                                                                                                                |
| ---------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `themes`         | 8    | 只能改 33 个语义颜色令牌，按默认主题校验对比度（正文 4.5，强调色 3.0）                                                                                                              |
| `locales`        | 40   | 每包最多 5,000 条，每条 2,000 个字符，不含 `<` 与 `>`。安全、权限与审查卡相关的键（`plugins.`、`oauth.`、`connect.`、`security.` 等前缀）不可覆盖；确认框与插件设置页始终用宿主文案 |
| `catalogs`       | 4    | 每包最多 500 个服务                                                                                                                                                                 |
| `webhooks`       | 4    | `POST` 或 `PUT`，最多 8 个字段、16 个请求头、8,192 字符的请求体。占位符：`{{digest.*}}`、`{{config.<字段>}}`、`{{secret.<字段>}}`                                                   |
| `cards`          | 8    | 卡位 `overview`、`report`、`public.widget`                                                                                                                                          |
| `editorSections` | 4    | 订阅编辑器里按 Schema 画的一节，存为插件的实体数据；不再声明的分区数据保留，只是不再显示                                                                                            |
| `surfaces`       | 12   | 见[界面与操作](#界面与操作)                                                                                                                                                         |
| `actions`        | 8    | `{ id, on, title, icon?, opens }`                                                                                                                                                   |
| `collections`    | 8    | 见[集合声明](#集合声明)                                                                                                                                                             |
| `tools`          | 8    | 见[给 AI 用的操作](#给-ai-用的操作)                                                                                                                                                 |
| `remote`         | 各 1 | Tier 3 端点                                                                                                                                                                         |

贡献项 ID（卡片、编辑器分区、界面、操作）匹配 `^[a-z][a-z0-9-]{0,31}$`。一个实例最多装 20 个插件。

### 给 AI 用的操作

`contributes.tools` 让 MCP 客户端与内置助手也能做界面上能做的事。插件代码不在服务端运行，所以操作是一份声明：宿主逐步执行、先预览，再把账本与插件记录一起保存。限 Tier 2 与 Tier 3 且声明了 `app` 上下文，最多 8 个，每个不超过 16 KiB。

| 字段          | 说明                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`          | 与其他贡献项 ID 规则相同                                                                                              |
| `title`       | 显示在确认卡上，可多语言                                                                                              |
| `description` | 一句话，280 字符以内。AI 读取输入格式前只看得到这一句，写清做什么、不动什么                                           |
| `input`       | 对象 Schema，须有 `additionalProperties: false`，字段名须是标识符                                                     |
| `steps`       | 1 到 16 步，按顺序执行，至少有一步是 `put`、`join` 或 `ledger`                                                        |
| `summary`     | 卡片上最多 12 行：`{ label, value 或 text, currency?, months?, when? }`。账本改动一律由宿主另行列出，与摘要怎么写无关 |

| 步骤（`use`）   | 作用                                                      | 参数                                                                             | 结果                                      |
| --------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| `find`          | 按 ID 或唯一名称找自己的一条记录                          | `collection`、`ref`、`by`、`where?`                                              | `id`、`data`                              |
| `absent`        | 已有同类记录就停下                                        | `collection`、`same: [{ field, value }]`、`where?`、`not?`                       |                                           |
| `put`           | 新建记录，或合并进 `id` 那条；值为 `null` 表示去掉该字段  | `collection`、`data`、`id?`                                                      | `id`、`data`                              |
| `subscriptions` | 把名称或 ID 解析成订阅                                    | `refs?`、`within?`、`shareable?`、`min?`                                         | `ids`、`names`、`items`                   |
| `person`        | 名册里的人，或一个新称呼                                  | `ref`                                                                            | `id`、`name`、`key`                       |
| `currency`      | 校验币种代码                                              | `value`                                                                          | `code`                                    |
| `split`         | 按最小货币单位拆账：按月成本、按 `weights`，或照 `manual` | `total`、`currency`、`over`、`weights?`、`manual?`                               | `total`、`parts`、`manual`                |
| `sum`           | 把拆账的几份加起来                                        | `of`、`currency`、`only?`                                                        | `total`                                   |
| `join`          | 把一个人加进每条订阅的合租，没开合租的先开                | `subscriptions`、`person`、`amounts`、`currency`、`billEvery`、`seats`、`total?` | `links`、`person`、`parts`、`total`       |
| `ledger`        | 六个提案动作之一                                          | `action`、`args`                                                                 | `subscriptionId`、`memberId`、`receiptId` |

用 `as` 给结果起名，后面就能引用。表达式只有四种，没有运算：

- `{ "$": "bundle.data.seats", "or": 2 }`：读 `input`、`today`、`base`（本位币）或前面某步的结果。
- `{ "$if": <表达式>, "is": <表达式>, "then": <表达式>, "else": <表达式> }`：不写 `is` 时看有没有值。
- `{ "$each": <列表>, "value": <表达式> }`：里面用 `item`，不可嵌套；列表超过 50 项会直接停下。
- `{ "$id": "s" }`：生成带该前缀的 ID。

`split`、`sum`、`join` 的金额都不得细过币种的最小单位，手动拆账要给每条订阅各写一个金额。`join` 不改已在订阅上的人原来的收费：`links`、`parts` 与 `total` 给的是实际金额，币种或计费周期不同时直接停下。把用户说的价格传给 `total`，实际合计对不上时也会停下。

每一步都要有对应能力：动自己的记录要 `plugin:records`，`join` 与 `ledger` 要 `proposal:write`，读数据要对应投影；没授予的操作不会提供给 AI。声明操作会记一条风险原因 `mcp-tools`；升级时新增操作，或已有操作新用到某个改账动作，都要用户重新同意。[`carpool-bundle`](../examples/plugins/carpool-bundle/bundle.json) 里有三个现成例子。

### 图标规范：卡片 Logo 与导航图标分工

Calends 将**彩色卡片 Logo**与**单色导航图标**拆分为两个独立字段，让插件市场有清晰的产品识别度，同时保持侧边栏克制统一：

| 展示位置                          | 清单字段            | 允许取值                                                                                                                                             | 设计与安全约束                                                                                                                                                                                                                                                  |
| --------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 插件市场与「已安装」卡片          | `manifest.icon`     | 随包 `.svg` 资源（须在 `assets` 中声明且 ≤ 16 KiB），或宿主内置白名单 `PLUGIN_ICONS`                                                                 | 推荐提供正方形彩色圆角 SVG（`viewBox="0 0 64 64"`，主体采用 52×52 / `rx="14"` 圆角方块）提升辨识度；由于 `<img>` 隔离加载不继承宿主 `currentColor`，请选用浅色与深色模式都清晰的配色。禁止远程图片地址、`<script>`、`<foreignObject>`、内联事件属性及星形图标。 |
| 侧边栏、手机「更多」、操作与 `⌘K` | 界面或操作的 `icon` | 严格限定宿主单色线性图标（`chart`、`cal`、`list`、`wallet`、`coins`、`receipt`、`file`、`folder`、`bell`、`leaf`、`globe`、`link`、`users`、`swap`） | 导航区不放彩色图形。用户可在「设置、侧边栏」隐藏任意插件页，仍能从「已安装」卡片或 `⌘K` 打开。                                                                                                                                                                  |

### 稳定与实验扩展点

| 跨全部 `1.x` 宿主稳定                          | 实验性（宿主次版本可能调整）                                                                                                                                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`、`locale`、`catalog`、`notify.webhook` | `card.overview`、`card.report`、`public.widget`、`editor.section`、`nav.page`、`row.action`、`palette.command`、`proposal`、`fx.provider`、`notify.channel`、`backup.store`、`importer.parser`、`outbox`、`tool` |

`1.x` 兼容承诺：在 `1.x` 内，宿主不会移除稳定扩展点，不会把稳定上限收紧到拒收此前合法的稳定插件包，也不会改变任何能力的含义。实验扩展点可能在次版本新增字段或调整结构；此时宿主只跳过不兼容的那一条（例如签名目录里的单个条目），不会拖垮整份目录。对稳定扩展点的破坏性变更需要 API `2.0`，声明 `^1.0` 的插件不会与之匹配。

### 版本号：严格 SemVer 2.0.0

`version` 必须是 `MAJOR.MINOR.PATCH`，可带先行版本（`1.3.0-beta.1`）：

- 不接受构建元数据（`+build`）、开头的 `v`、前导零（`01.0.0`、`1.0.0-01`）与空标识符（`1.0.0-..`）。
- 每个数字段最多 6 位，先行版本最多 32 个字符，整串最多 64 个字符。
- 排序遵循 SemVer 第 11 节：`1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-beta.2 < 1.0.0-beta.10 < 1.0.0-rc.1 < 1.0.0`。

升级必须严格更高。同版本或更低版本返回 `409 version_not_newer`，本地文件重装与同包修复除外。SDK 里的 `compareSemver` 与 `isStrictSemver` 与宿主规则逐字一致。

### 集合声明

```json
{
  "id": "entries",
  "schemaVer": 1,
  "schema": { "type": "object", "properties": { "packageId": { "type": "string" }, "date": { "type": "date" }, "amount": { "type": "number" } } },
  "indexes": ["packageId", "date"],
  "refs": { "subscriptionIdFields": ["subscriptionIds"] },
  "mcpReadable": true
}
```

- `id`：`^[a-z][a-z0-9_-]{0,31}$`，`batch` 为保留名。
- 记录 ID：`^[A-Za-z0-9_-]{1,64}$`。
- `schemaVer`：1 到 1,000,000 的整数，默认 1，每条写入的记录都带上它。
- `schema`：下面的解释型 JSON Schema 子集，顶层必须是 `type: 'object'`。
- `indexes`：最多 3 个顶层属性，类型为 `string`、`date`、`number`、`integer` 或 `boolean`，依次对应 `idx1`、`idx2`、`idx3`。
- `refs.subscriptionIdFields`：最多 4 个类型为 `string` 或 `string` 数组的属性，存放核心订阅 ID。单条记录最多引用 50 个 ID。
- `mcpReadable`：默认 `false`。为 `true` 时，各层级的属性名都必须符合 `^[a-zA-Z_][a-zA-Z0-9_]{0,47}$`。

Schema 子集：`type`（`boolean`、`integer`、`number`、`string`、`date`、`object`、`array`）、`format: 'date'`、`enum`（最多 100 个值）、`minimum`、`maximum`、`minLength`、`maxLength`、`minItems`、`maxItems`、`required`、`properties`（每个对象最多 64 个）、`items`、`additionalProperties: false`、`title` 与 `description`（200 个字符）、`default`（4 KiB）。嵌套最多 8 层。`pattern`、`$ref`、`$defs` 与任何未知关键字一律拒绝：宿主不认识的约束绝不当成已校验。

### 集合演进规则

- 新增集合、新增可选属性、放宽约束都是安全的。
- 存储数据的含义变了就递增 `schemaVer`。旧记录保留旧的 `schemaVer`，读取时要做兼容，必要时在插件里迁移。即使库里记录的结构版本比当前声明旧或新，备份照样能恢复。
- **索引不可变。** 对已有的集合 ID，索引字段名与编码族（`s` 对应 string 与 date，`n` 对应 number 与 integer，`b` 对应 boolean）永远不能变：安装时返回 `400 collection_indexes_immutable`，回滚时返回 `409`。要换索引，新建一个集合 ID 再搬数据。
- 移除一个集合、之后又带着索引加回来：只要库里还有更早声明留下的记录（含软删除），就会被拒绝，因为那些记录是按更早的声明编码的。先硬删除残留记录，或换一个新 ID。

### 宿主保留键

`outboxEnabled`、`mcpReadEnabled`、`mcpAllowWriteToken` 与 `mcpToolsEnabled` 属于宿主。插件包不得预设（`host_preset_forbidden`），`config` Schema 不得声明（`reserved-key`），通用配置接口会忽略它们，插件代码也永远读不到。它们只能经各自的设置开关修改，恢复备份与更换来源时一律重置为关闭。

## 3. 存储与数据访问

### 选哪种存储

| 存储     | 权限             | 形态                                                      | 上限                          | 适合                                 |
| -------- | ---------------- | --------------------------------------------------------- | ----------------------------- | ------------------------------------ |
| 键值     | `plugin:kv`      | 键到 JSON 值；键为 `^[A-Za-z0-9_.:-]{1,128}$`，不能全是点 | 每个值 64 KiB，每个插件 1 MiB | 设置、游标、小缓存                   |
| 实体数据 | `plugin:entity`  | 每个插件在每个核心订阅上挂一个 JSON 对象                  | 每个对象 32 KiB               | 在 `editor.section` 里显示的附加字段 |
| 集合记录 | `plugin:records` | 带 Schema、3 个索引、CAS 与批量写入的类型化集合           | 见[硬性限制](#记录与存储)     | 领域数据：套餐、服务器、成员、流水   |

以上写入都不推进核心账本版本号，插件数据有自己的版本号。

### 记录结构与接口

宿主返回的一条记录：

```json
{ "id": "demo-pkg-1", "version": 3, "schemaVer": 1, "data": { "name": "Family plan" }, "createdAt": "...", "updatedAt": "...", "danglingRefs": [] }
```

| 路由                                                                            | 插件调用                                                              | 说明                                                                  |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `GET /api/plugins/:id/records/:collection?...`                                  | `calends.records.query(collection, filter)`                           | 返回 `{ records, nextCursor }`                                        |
| `GET /api/plugins/:id/records/:collection/:recordId`                            | `calends.records.get(collection, id)`                                 | 软删除的记录返回 404                                                  |
| `PUT /api/plugins/:id/records/:collection/:recordId`                            | `calends.records.put(collection, id, data, expectedVersion?)`         | 请求体 `{ data, expectedVersion? }`，最多 128 KiB，返回 `{ version }` |
| `DELETE /api/plugins/:id/records/:collection/:recordId?expectedVersion=&hard=1` | `calends.records.delete(collection, id, { expectedVersion?, hard? })` | 返回 `{ version, deleted }`                                           |
| `POST /api/plugins/:id/records/batch`                                           | `calends.records.batch(ops)`                                          | 请求体 `{ ops }`，最多 512 KiB，返回 `{ versions }`                   |

写入要求插件处于启用状态。每次 `put` 都按集合 Schema 校验并逐字段重建；Schema 没声明的属性经清洗（去掉 `__proto__`，嵌套最多 8 层）后保留，除非 `additionalProperties: false` 拒收。

### 类型保序索引

索引值带类型前缀存储，`1` 与 `"1"` 不会撞车，数字按数值排序：

| 类型                | 编码                                                                               |
| ------------------- | ---------------------------------------------------------------------------------- |
| `string`、`date`    | `s:<值>`；超过 128 个 UTF-8 字节直接报 `400 index_value_too_long`（绝不截断）      |
| `boolean`           | `b:0` 或 `b:1`                                                                     |
| `number`、`integer` | `n:<16 位十六进制>`：IEEE-754 大端，负数按位取反、非负数翻转符号位，字典序即数值序 |

索引属性缺失或为 `null` 时不写索引值，这些记录不会被索引条件匹配到。

查询参数（作为 `filter` 对象传入）：

- `idx1`、`idx2`、`idx3`：精确匹配。直接传原值，宿主按索引类型编码（布尔值用 `true`/`false`/`1`/`0`，数字按文本传）。
- `idx1Gte`、`idx1Lte`：第一个索引上的闭区间，适合日期与金额。
- `sort`：`updated_desc`（默认）、`updated_asc`、`idx1_asc`、`idx1_desc`。按索引排序只返回未删除且 `idx1` 非空的记录。
- `limit`：默认 50，最大 100。
- `cursor`：上一页的 `nextCursor`。游标是 `(排序键, 记录 ID)` 的键集游标，同一时间戳的记录不会漏也不会重。
- `includeDeleted`：包含软删除的记录（只对 `updated_*` 排序生效）。

需要区间过滤的字段放在 `indexes` 第一位。

### 行级 CAS 与原子批量

`expectedVersion` 控制并发：

| 取值 | 含义                               |
| ---- | ---------------------------------- |
| 省略 | 不比较，后写覆盖                   |
| `0`  | 记录必须不存在（软删除视为不存在） |
| `n`  | 当前未删除的记录必须正好是版本 `n` |

一批最多 50 条操作，每条是 `{ op: 'put', collection, recordId, data, expectedVersion? }` 或 `{ op: 'delete', collection, recordId, expectedVersion?, hard? }`。同一批里 `(collection, recordId)` 只能出现一次（`400 duplicate_batch_key`）。整批是一个数据库事务：任一 CAS、配额或预算检查失败，全部回滚。

| 状态码 | 代码                  | 服务端消息                                | 含义                             |
| ------ | --------------------- | ----------------------------------------- | -------------------------------- |
| 409    | `write_conflict`      | `record changed elsewhere`                | CAS 检查失败                     |
| 413    | `quota_exceeded`      | `plugin record quota exceeded`            | 超出单插件或全实例配额           |
| 413    | `record_too_large`    | `record too large`                        | 单条记录超过 32 KiB              |
| 429    | `rate_limited`        | `daily record write budget exceeded`      | 本插件今天（UTC）已写满 5,000 次 |
| 400    | `invalid_record`      | `record does not match collection schema` | Schema 校验失败                  |
| 400    | `too_many_operations` | `at most 50 operations`                   | 批量过长                         |

HTTP 调用方拿到 `{ error, code }`。在插件里，调用以带 `code` 的 `Error` 拒绝（上表的代码，或 `forbidden`、`not_found` 这类宿主代码），按 `code` 判断，不要匹配文字。

### 软删除、复活与硬删除

- 普通删除是软删除：记录还在，`version` 递增，读取时隐藏。**软删除的记录照样计入配额。**
- 对已软删除的记录再次写入会让它复活：清空 `deleted_at`，`version` 接着旧值往上加（防 ABA），`createdAt` 重置。
- `hard: true` 直接删掉记录，立即释放它占用的行数与字节。
- 备份只导出未删除的记录。

### 失效引用

集合声明了 `refs.subscriptionIdFields` 且插件持有 `subscriptions:summary` 时，每次读取都会附带 `danglingRefs`：引用了已不存在或指向代付订阅的那些 ID。它在读取时实时计算、从不落库，所以不会与你的写入冲突，也不会泄露你已存 ID 之外的任何信息。没有该权限时不出现 `danglingRefs`。

### 数据投影（`maskForPlugin`）

插件只能拿到 `maskForPlugin` 显式构造的字段。代付订阅（替别人付的）整条不出境。

| 投影                    | 返回                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `app` | `cron` | `public` | 风险                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ | -------- | ----------------------- |
| `overview:summary`      | `overview`：本位币、今天、订阅数、`monthly`（缺汇率时为 `null`）                                                                                                                                                                                                                                                                                                                                                                                                | 是    | 是     | 否       | 低                      |
| `subscriptions:summary` | `subscriptions`：ID、名称、分类、标签、当前价格、币种、周期、状态、日期、地区、付款方式 ID、`shared`                                                                                                                                                                                                                                                                                                                                                            | 是    | 是     | 否       | 中                      |
| `subscriptions:charges` | `charges`：金额、币种、日期、是否预测、类型。默认近 365 天，最长 3 年、最多 5,000 笔（`chargesTruncated`）                                                                                                                                                                                                                                                                                                                                                      | 是    | 是     | 否       | 中                      |
| `methods:summary`       | `methods`：ID、名称、类型、币种、地区                                                                                                                                                                                                                                                                                                                                                                                                                           | 是    | 是     | 否       | 中                      |
| `fx:rates`              | `fx`：基准币种、汇率、更新时间                                                                                                                                                                                                                                                                                                                                                                                                                                  | 是    | 是     | 否       | 低                      |
| `public:projected`      | `public`：与公开页同一份脱敏数据                                                                                                                                                                                                                                                                                                                                                                                                                                | 是    | 是     | 是       | 低                      |
| `people:summary`        | `people`：ID、称呼、`hasAvatar`。只出现在代付里的人不出境                                                                                                                                                                                                                                                                                                                                                                                                       | 是    | 否     | 否       | 高（`member-pii-read`） |
| `share:summary`         | `shares`：订阅 ID、角色、座位数、成员数、规则币种与周期                                                                                                                                                                                                                                                                                                                                                                                                         | 是    | 否     | 否       | 中                      |
| `share:collections`     | `shareCollections`：每位成员的状态、币种、`pendingAmount`、`paidCount`、`fee`、`feeCurrency`、`billEvery`、`joined`、`left`、`paidThrough`、`dueFor`，最近最多 60 条 `receipts`（`{ id, date, amount, currency, periods?, hasFile? }`）与 `receiptsTruncated`（时间窗内更早的收款没列出时为 `true`）；宿主有文件列表时 `hasFile` 为 `true` 或 `false`，没有时不给这一项；不含备注与联系方式。算不出的值为 `null`，缺收费数据的成员按 `owed`，绝不当成 `settled` | 是    | 否     | 否       | 高（`member-pii-read`） |

`cron` 包括定时任务与事件投递。`public` 上下文里永远只有 `public:projected` 生效。读取任何数据的 Tier 2 或 Tier 3 插件都会标为高风险（`executable-data-read`），提案、远程钩子、读取人员或收款、读数据同时声明出站、固定目的地的 Webhook、MCP 可读集合也各自记一条风险原因。升级时新增投影、上下文、出站主机、风险原因或新的 MCP 可读集合，都会要求用户重新授权（`risk_expansion`）。

## 4. 界面与原生 UI

插件界面就是数据。`main.js` 返回一棵节点树，宿主按 [`shared/plugin-ui.ts`](../shared/plugin-ui.ts)（节点与属性的唯一清单）校验，再用应用自己的 React 组件画出来。主题、深色模式、字号与间距随之而来。

### 界面与操作

`contributes.surfaces` 声明界面出现在哪里：

| `slot`                 | 位置                     | `params`         | 额外字段                    |
| ---------------------- | ------------------------ | ---------------- | --------------------------- |
| `nav.page`             | 侧边栏与「更多」里的整页 | 无               | `icon`                      |
| `family.mode`          | 合租页多一个模式         | 无               |                             |
| `family.view`          | 网格、列表旁多一个视图   | 无               |                             |
| `subscription.section` | 订阅详情末尾的区块       | `subscriptionId` | `when: { refs }`            |
| `person.section`       | 人员详情末尾的区块       | `personId`       | `when: { refs }`            |
| `sheet`                | 插件或操作打开的弹层     | 你传入的内容     | `size`：`narrow` / `detail` |

每个插件最多 12 个界面。`when.refs` 写你的某个声明了 `refs.subscriptionIdFields` 或 `refs.personIdFields` 的集合名：只有被它引用的对象才启动 Worker。一个详情页每个插件最多一个区块、总共最多四个，滚动到附近才加载。插件弹层最多叠两层。

`contributes.actions`（最多 8 个）是 `{ id, on, title, icon?, opens }`：`on` 为 `subscription` 或 `palette`，`opens` 指向你的某个 `nav.page` 或 `sheet` 界面。`subscription` 需要 `subscriptions:summary`，只读模式下不出现。

界面与应用内卡片要求 `capabilities.contexts` 含 `app`，`main` 必须是 `.js` 资源。公开页访客永远不运行它们。

### 界面定义

```js
calends.surface('main', {
  load: async ({ params, today }) => ({ rows: (await calends.records.query('entries', {})).records }),
  init: ({ data }) => ({ picked: null }),
  render: ({ data, state, form, ctx, t }) => ui.Page({ title: t('title') }, []),
});
```

- `load` 可以异步，用来读数据。账本、本插件数据、日期或语言变化时重跑。
- `init` 只跑一次，返回初始 `state`。
- `render` 必须同步，返回节点或 `null`（区块返回 `null` 时不占位置）。
- `ctx` 含 `params`、`today`、`locale`、`compact`、`readonly`、`slot`、`surfaceId`。

事件处理函数之外只能调用 `calends.getData()`、`calends.records.get/query` 与 `calends.kv.get`。

### 节点

| 类别 | 节点                                                                                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 布局 | `Page`、`Sheet`、`Panel`、`Group`、`Cell`、`Stack`、`Row`、`Grid`、`Tabs`、`Seg`                                                                                                                  |
| 展示 | `Text`、`Badge`、`Hint`、`Money`、`Date`、`Metrics`、`Notice`、`Empty`、`Table`、`EntityCard`、`Timeline`、`MonthGrid`                                                                            |
| 实体 | `SubIcon`、`SubIcons`、`SubName`、`SubLink`、`PersonName`、`PersonAvatar`、`PersonAvatars`                                                                                                        |
| 操作 | `Button`、`IconButton`、`ConfirmButton`、`Menu`                                                                                                                                                   |
| 表单 | `Form`、`MoneyField`、`DateField`、`TextField`、`NoteField`、`NumberField`、`CurrencyField`、`SelectField`、`ToggleField`、`StepperField`、`ChipsField`、`SubPicker`、`PersonPicker`、`CheckList` |

精确属性见 SDK 的 `UIProps`。需要留意：

- 带 `onPress` 的节点、列表的行与项都要稳定的 `key`，缺了这一行不画。
- `Money` 给 `value` 加 `currency`，或给 `parts` 让宿主折算到本位币。`value: null` 画短横线，绝不当作 `0`。
- 实体节点只收 ID，只画已授权数据范围内的对象；其余（含代付订阅）画中性占位。
- 文案可以是 `{ template, vars }`，`vars` 用 `Money`、`Date`、`SubName`、`PersonName` 节点，各语言保有自己的语序。同一个变量最多写两次。
- `Timeline` 行给 `segments`，或只给 `subscriptionId` 让宿主按扣款画（需要 `subscriptions:charges`，前后各三年）。`window` 最长 3,660 天，年份在 1900 到 2199 之间。

### 表单

`render` 里用 `form(id, initial)` 声明表单并取当前 `values`，`ui.Form({ id, onSubmit, onChange, errors }, 字段)` 画出来。草稿归宿主：正在输入的内容不会被覆盖，输入法组字不被打断。

- `onChange` 收 `{ name, values }`：文本和数字字段停止输入 120 ms 后触发，其余控件立即触发。
- `onSubmit` 只收当前画出来的字段。空字段不出现，绝不是 `0`。读不成数字的草稿会挡住提交。
- 返回 `errors`（`{ 字段: 文案 }`、`{ 字段: { 项: 文案 } }`，`_` 为整张表单）即可显示；改过的字段错误随即消失。
- `api.form(id).set(values)` 改值，`markSaved()` 标记已保存。换掉 `Form` 的 `key` 会重置。
- 提交等于眼前所见：从看到到点击之间自动金额（`MoneyField` 的 `placeholder`）变了，本次提交取消，需再点一次。写在 `Text` 里的金额不在这项检查内。

### 事件与操作许可

处理函数是 `(payload, api)`。`api` 提供：

| 调用                                                                        | 需要                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------ |
| `setState(patch)`、`form(id)`                                               | 无                                               |
| `records.put/delete/batch`、`kv.set/delete`                                 | `plugin:records`、`plugin:kv`                    |
| `open(sheetId, params)`、`close(value)`                                     | 一次真实点击                                     |
| `propose(action, args)`、`proposeBatch(steps)`                              | `proposal:write` 与真实点击                      |
| `openCore('subscription' \| 'member', ids)`、`navigate({ subscriptionId })` | 对应数据范围与真实点击                           |
| `attachReceiptFiles(targets)`                                               | `proposal:write`、`share:collections` 与真实点击 |

一次真实点击发一张 15 秒有效的许可，第一个这类调用就用掉。定时器、`load` 和防抖触发的表单变更没有许可。同一个处理函数里，只有提案已确认、`open` 正常关闭或至少挂上一张凭证之后，才会再得到一张；其他结果之后只能 `close`。

`propose` 的结果是 `{ status: 'confirmed', results, synced }`、`{ status: 'cancelled' }` 或 `{ status: 'unknown', proposalId }`。`unknown` 时表单锁住：不要自行再提交同一笔写入。`open` 在弹层关闭时返回。

`propose` 只接受 `create_subscription`、`update_subscription`、`record_payment`、`record_receivable`、`set_share`、`save_share_member`（没有删除），1 到 8 步一起写入或都不写。代付订阅对它不可见。确认卡展示宿主自己算出的差异，不展示你的文字，按钮在前 500 ms 不可点。`set_share` 只能把并非仅参与的订阅设为 `owner`，`rule_from` 不早于今天，`seats` 不少于在车成员加车主；更新成员只接受 `fee`、`fee_currency`、`bill_every`、`follow_rule` 和不早于今天的 `fee_from`。新增成员不能带 `left`、`leave_refund`、`fee_from`，给了 `bill_every` 或 `fee_currency` 就必须给 `fee`；`bundle.parent` 只认订阅 id；`record_payment` 不能带 `replace`、`allow_duplicate`；什么都不改的提案被拒绝。`record_receivable` 只记合租收款，`update_subscription` 不可设 `shift_billing`。`url`、`manage_url` 只接受 http(s) 地址。

### 语言

`manifest.strings` 把语言映射到 `{ 键: 文案 }` 的 `.json` 资源。宿主依次取应用语言、其主语言、`en`、第一个；`t(key, { name })` 填 `{name}`。`t` 没有复数规则，带数量的句子要写成任何数字都通顺。界面与操作标题写成 `{ default, "<语言>": ... }`，每个最多 40 字、最多 20 种语言。`manifest.name` 和 `description` 是纯字符串，不能本地化。Calends 支持 `de`、`en`、`es`、`fr`、`id`、`ja`、`ko`、`pt-BR`、`ru`、`tr`、`vi`、`zh-CN`、`zh-HK`、`zh-TW`。

### 出错时

`load`、`render` 或事件处理抛错时，宿主显示重试或出错状态，并往浏览器控制台写一条记录：

```text
[calends plugin dev.example.hello] surface main load-failed: TypeError: data.map is not a function
  at main.js:3:18
```

节点树被拒绝时，记录里有插件 ID、界面 ID 和出错的位置。连续崩溃三次后插件暂停，刷新页面恢复。

## 5. 界面约定

### 建议

这一节不会拦安装，只是让插件看起来像 Calends 的一部分。[`component-gallery`](../examples/plugins/component-gallery/) 的「基础」页展示宿主使用的颜色语气、字号、间距与圆角。

| 主题       | 推荐                                                                  | 避免                                          |
| ---------- | --------------------------------------------------------------------- | --------------------------------------------- |
| 说明小字   | `Cell({ label: '备份' }, [开关])`，`sub` 只放上次备份时间这类实时状态 | 用 `sub` 或 `Group.foot` 解释开关或规则的含义 |
| 重复数字   | 一页里同一个合计只出现一次，名称和正负号一致                          | `Metrics` 里一次，面板标题里又一次            |
| 金额       | `ui.Money({ value, currency })`，不知道就给 `value: null`             | `ui.Text({ text: '¥' + (x \|\| 0) })`         |
| 名称       | `ui.SubName({ id })`、`ui.PersonName({ id })`                         | 把名称抄进自己的记录再打印出来                |
| 颜色语气   | 逾期用 `loss`，等别人处理用 `warn`，收入用 `gain`（红绿跟随用户设置） | 把语气当装饰                                  |
| 按钮       | 一个视图一个 `primary`，删除用 `ConfirmButton`                        | 多个主按钮；删除放在普通 `Button` 上          |
| 选项       | 两到四个短名称用 `Seg`，更多用 `SelectField`                          | 在 `Seg` 里写句子                             |
| 徽标       | 一个词或一个数                                                        | 在 `Badge` 里写一句话                         |
| 没有内容   | `ui.Empty({ title })`，区块返回 `null`                                | 用 `Notice` 介绍功能怎么用                    |
| 图标与符号 | 用宿主图标                                                            | 用星星、闪光或 emoji 做装饰                   |

### 宿主强制规则

- 节点只表达语义：没有样式、类名、颜色、像素、HTML、URL 属性，未知属性被丢弃。
- 未知节点、类型错误或超限，整棵树被拒绝。
- 账本只能经用户确认的提案改动；打开、提案、跳转需要真实点击。
- 实体节点只画已授权数据范围内的对象。
- 未知的金额与日期是 `null`，画短横线。

## 6. 硬性限制与安全约束速查

### 资源与插件包

| 限制                       | `install.sh`（systemd）                                 | Docker                               | Cloudflare（有 R2，`FILES`） | Cloudflare（无 R2，默认） |
| -------------------------- | ------------------------------------------------------- | ------------------------------------ | ---------------------------- | ------------------------- |
| 资源存储位置               | `/var/lib/private/calends/files/plugins/blobs/<sha256>` | `/data/files/plugins/blobs/<sha256>` | R2 `plugins/blobs/<sha256>`  | D1 表 `plugin_blobs`      |
| 单文件                     | 512 KiB                                                 | 512 KiB                              | 512 KiB                      | 256 KiB                   |
| 单插件（全部资源）         | 2 MiB                                                   | 2 MiB                                | 2 MiB                        | 512 KiB                   |
| 每份清单的资源数           | 32                                                      | 32                                   | 32                           | 32                        |
| GitHub 插件包下载          | 3 MiB                                                   | 3 MiB                                | 3 MiB                        | 3 MiB                     |
| `calends-plugin.json` 指针 | 16 KiB                                                  | 16 KiB                               | 16 KiB                       | 16 KiB                    |
| 每个实例的插件数           | 20                                                      | 20                                   | 20                           | 20                        |

资源按内容寻址，每次读取都核对 SHA-256，不符绝不下发。想在所有部署上都能装，就让每个文件小于 256 KiB、整个插件小于 512 KiB。

### 记录与存储

三种部署一致：

| 限制                   | 数值                                       |
| ---------------------- | ------------------------------------------ |
| 单条记录               | 序列化后 32 KiB                            |
| 单插件                 | 2 MiB 且 5,000 行，含软删除记录            |
| 全实例（所有插件合计） | 6 MiB 且 15,000 行                         |
| 单插件写入次数         | 每 UTC 日 5,000 次（写入、软删除与硬删除） |
| 批量                   | 50 条操作，请求体 512 KiB                  |
| 单次 `PUT`             | 请求体 128 KiB                             |
| 查询分页               | 默认 50，最大 100                          |
| 单条记录引用的订阅数   | 50                                         |
| 字符串索引值           | 128 个 UTF-8 字节                          |
| KV                     | 每个值 64 KiB，每个插件 1 MiB              |
| 扩展数据（entity）     | 每个插件在每个订阅上 32 KiB                |
| 密钥                   | 每个插件 16 个，每个 4,096 个字符          |

配额检查只拦截让用量变大的批次，所以即使已经超额，缩小记录与删除也总能成功。

### 沙箱、会话与界面

| 限制     | 数值                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------ |
| 卡片计算 | 每次 500 ms，超时终止 Worker；连续失败 3 次本次会话停用该插件                                                      |
| 卡片输出 | `CardSpec` 32 KiB、深度 8、20 行或条目、366 个趋势点、每页 4 张卡、标题 60 字、文本 160 字；Worker 原始回复 64 KiB |
| 节点树   | 256 KiB、4,000 节点、深度 16、单段文字 500 字、单个列表 1,000 条、16 个表单、每秒 10 棵树                          |
| 会话     | 每个插件一个 Worker，同时 4 个；不可见的先回收                                                                     |
| 看门狗   | 处理函数须在 2 秒内交还控制；连续崩溃 3 次停用插件                                                                 |
| 调用     | 超时 15 秒、每个界面同时 16 个且每秒 20 次、参数 64 KiB                                                            |
| 点击许可 | 15 秒，用一次                                                                                                      |
| 提案     | 每插件每小时 20 个、有效 10 分钟、请求体 32 KiB                                                                    |

插件代码运行在锁定页面（`sandbox="allow-scripts"`、不透明来源、`connect-src 'none'`）里的 Web Worker 中。`fetch`、`XMLHttpRequest`、`WebSocket`、`importScripts`、`indexedDB`、`caches`、嵌套 `Worker` 等全局对象已删除。起不了 Worker 时插件直接失败，代码绝不跑在页面主线程上。

### 公开页

访客浏览器永远不执行插件 JavaScript。所有者的浏览器只用 `maskForPublic` 的数据计算 `public.widget` 卡片，并上传 `CardSpec` 快照。服务端按公开模式复核（任何文字都不许含网址或脚本协议，来源角标强制改成清单里的插件名），并记下四个内容哈希：脱敏数据、公开页设置、清单与所有者当天日期。访客只会拿到四个哈希仍然全部吻合的快照，否则这张卡片不显示。

### MCP 只读元工具

两个宿主自写的工具 `list_plugin_collections` 与 `query_plugin_records`，只在某个已启用插件有 `mcpReadable` 集合，**并且**用户为该插件打开了 **MCP 只读访问** 时出现。新装、恢复备份与更换来源后都是关闭的。

- `list_plugin_collections` 只返回 `{ pluginId, collection, schemaVer, fields: [{ name, type, indexed }], indexes }`。标题、描述、默认值与清单描述全部剥掉，插件文字无法作为指令传给模型。
- `query_plugin_records` 只读未删除的记录，每次最多 50 条，字符串截到 2,000 个字符、对象键截到 64 个字符，结果包在 `{ untrustedPluginData: true, notice, source: "plugin:<id>", records, nextCursor, truncated }` 里。
- 封套大小：外部 MCP 客户端 40 KiB，应用内助手查询 20 KiB、列集合 16 KiB。记录整条装入，放不下的那条省略并标 `truncated: true`，附带续读游标。
- 未授权与不存在的集合返回同一个错误。
- 持有 `write` 作用域的外部 MCP 令牌默认看不到这两个工具，除非用户为该插件另外打开 **允许写权限令牌**。
- 已吊销的插件永不暴露。没装插件时，工具列表与以前完全一致。

### MCP 插件操作

不管装了多少插件，AI 客户端最多只多三个工具，细节用到才读：`list_plugin_tools`（ID 与一句话说明）、`describe_plugin_tool`（某一个的输入格式）与 `run_plugin_tool`。只有已启用插件声明了[操作](#给-ai-用的操作)，**并且**用户为它打开了 **允许 AI 执行操作** 时才出现。新装、恢复备份与更换来源后都是关闭的，与读取权限互不影响。它们可用时，还会提示 AI：核心工具查不到的名字可能是插件记录，所以操作的名称与说明请用用户会说的词。

- 只有读写令牌与内置助手看得到。助手每次保存前仍要用户在卡片上确认。
- `run_plugin_tool` 带 `dry_run: true` 时返回账本差异、要写的记录、沿用原价的成员与一个 `plan`。保存必须带这个 `plan`；宿主会重算一遍，与预览有任何不同就拒绝。
- 账本、插件记录与已用的 `plan` 在同一批里保存，要么全写要么全不写。同一个 `plan` 重复提交，返回第一次的结果并带 `already_saved: true`。
- 插件升级、停用、重装或权限变过之后，旧的 `plan` 作废。`plan` 有效 24 小时；每个插件每小时最多预览 120 次，一次最多改 32 项账本内容。
- 装了插件时 `get_settings` 会多一项 `plugins`（ID、版本、是否启用、`ai_read`、`ai_tools`），客户端据此告诉用户去打开什么。安装与授权只能在应用里做。

### 吊销、防降级、换来源与回滚

- **吊销**：官方签名目录与签名社区索引都带 `revokedIds`。被吊销的插件不能安装、预览、升级、回滚或重新启用，资源不再下发，不能提交提案、同步汇率、解析导入或发布公开快照，也不能打开 MCP 读取与事件投递（`403 plugin_revoked`）；它的 MCP 工具、事件投递、提醒渠道、远端备份、公开页卡片与公开主题立即停止。
- **旧版宿主**：自托管的 Calends 常常比插件旧。用到 `1.0` 之后新增的能力时，把 `api` 提高（如 `^1.1`）：旧宿主会返回 `409 host_outdated`，请用户先更新 Calends。签名目录可以把同一插件的多个版本从新到旧并列，宿主取第一个自己支持的。
- **防降级**：升级必须严格更高（`409 version_not_newer`）。
- **换来源**：来源键为 `official`、`local`、`github:<owner>/<repo>`（小写，忽略 Tag）或 `registry:<origin><path>`。用另一来源的包替换已装插件需要显式同意（`409 source_conflict`），之后会清掉宿主授权（`mcpReadEnabled`、`mcpAllowWriteToken`、`mcpToolsEnabled`、`outboxEnabled`）、已存密钥与待发事件。
- **回滚**：每次版本变化都把上一版本的元数据存进单个槽位。`GET /api/plugins/:id/rollback/preview` 报告风险、缺失资源与库里更新的 `schemaVer`；`POST /api/plugins/:id/rollback` 带 `{ expectedCurrentVersion, acceptRiskExpansion? }` 原子切回并清空槽位。资源缺失时返回 `409 rollback_assets_missing`。

## 7. 最佳实践与反模式

### 领域数据与核心账本并存

复杂台账（家庭合租套餐、服务器机群、成员分摊）放在你自己的集合里。订阅、支出、多订阅成本池与催收，唯一真相始终在核心账本。

| 推荐                                                              | 避免                                               |
| ----------------------------------------------------------------- | -------------------------------------------------- |
| 把核心订阅 ID 存进 `refs.subscriptionIdFields` 声明的字段         | 把订阅名称、价格或成员抄进记录，并当成最新数据使用 |
| 把 `danglingRefs` 显示为醒目的提示，让用户重新关联                | 订阅被删后悄悄丢弃或改写相关记录                   |
| 需要变成真实支出时，用 `propose('create_subscription', ...)`      | 把你的流水当成「支出」，自己加进 Calends 的合计    |
| 一类实体一个集合（`packages`、`entries`），在要过滤的字段上建索引 | 每个用户一条巨型记录，撞上 32 KiB 且每次写入都冲突 |
| 每笔金额都带币种，按币种分别合计                                  | 跨币种直接相加，或换算却不说明用的哪个汇率         |

[`resource-ledger`](../examples/plugins/resource-ledger/) 完整演示了这种模式。

### 币种与缺失金额

- `overview.monthly`、`pendingAmount` 与 `paidCount` 在宿主算不出时为 `null`。显示「未知」，绝不把 `null` 显示成 `0` 或已结清。
- 不知道的金额就不写，而不是写 `0`；合计时单独统计未知条目数。
- `fx.rates` 以 `fx.base` 为基准。缺某个汇率时保留原币种，不要自己编一个换算。

### 处理 409、413 与 429

- `write_conflict`（409）：重新读取记录，显示最新值，让用户重试。新建时用 `expectedVersion: 0`，双击也不会建出重复记录。
- `quota_exceeded`（413）：告诉用户并提供清理入口。软删除不释放配额，硬删除才释放。
- `rate_limited`（429）：每日预算在 UTC 00:00 重置。把相关写入合成一批，不要每次按键都写。
- 调用因频率或并发上限被拒：去抖并等待调用完成，不要在循环里狂发。

### 本地调试与 allowReinstall

只有已装副本与新包都来自本地文件时，才允许重装同版本或更低版本。**从文件安装** 会显示更新确认卡，确认后发送 `allowReinstall: true`；`POST /api/plugins/install` 接受同一个参数。你的记录、KV、扩展数据、设置与密钥都会保留。发布前记得升版本号：从 GitHub、签名目录与官方目录安装时一律不允许重装。

开发时请用一个独立的测试实例和虚构数据，绝不要把实验中的插件装到真实账本上。

## 8. 打包、GitHub 发布与社区收录

### 插件包格式

```json
{ "manifest": { "...": "...", "assets": { "main.js": "<sha256 hex>" } }, "assets": { "main.js": "<文件原文>" } }
```

`assets` 里的每个键都必须在 `manifest.assets` 中声明，值是该文件 UTF-8 原文的 SHA-256；声明过的资源也必须都在包里。插件包不得含 `secrets`、预设的 Webhook 字段或宿主保留键。只接受文本资源：`js`、`css`、`html`、`json`、`svg`。

### 生成 bundle.json

```js
// build.mjs：node build.mjs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const bundle = JSON.parse(readFileSync('bundle.json', 'utf8'));
const assets = {};
for (const path of Object.keys(bundle.manifest.assets ?? {})) {
  const text = readFileSync(path, 'utf8');
  bundle.manifest.assets[path] = createHash('sha256').update(text).digest('hex');
  assets[path] = text;
}
writeFileSync('bundle.json', `${JSON.stringify({ manifest: bundle.manifest, assets }, null, 2)}\n`);
```

参考插件带了同样的脚本 [`build.mjs`](../examples/plugins/resource-ledger/build.mjs)。发布前先校验：在 Calends 源码里调用 `shared/plugin-contract.ts` 的 `validatePluginManifest`，或装到测试实例上。

### calends-plugin.json 指针（可选）

默认读取 Tag 下仓库根目录的 `bundle.json`。想放在别处，就在根目录加 `calends-plugin.json`：

```json
{ "bundle": "dist/bundle.json" }
```

路径必须是相对路径，以 `.json` 结尾，最多 4 段，不含 `%`、`..` 与 `\`。指针最多 16 KiB，插件包最多 3 MiB。

### 在 GitHub 发布

1. 设好 `manifest.version`，例如 `1.2.3`，重新生成 `bundle.json`。
2. 提交并推送一个与之完全对应的 Tag：`v1.2.3` 或 `1.2.3`。宿主会核对「去掉开头 v 的 Tag === `manifest.version`」（`422 tag_version_mismatch`）。
3. 用户在 **设置 → 插件 → 从 GitHub 安装** 里填 `github:owner/repo@v1.2.3`（或 `owner/repo@v1.2.3`）。

规则：裸 `owner/repo`、`@main`、`@master`、`@latest`、`@dev` 等分支以及提交 SHA 一律返回 `400 pin_required`。宿主只从 `raw.githubusercontent.com` 的 `refs/tags/<tag>` 下载，固定发送 `User-Agent: Calends-Plugin-Platform/1.0`，不跟随任何跳转（仓库改名或转让后会直接解析失败，而不是悄悄指向别处），安装时从不调用 `api.github.com`。预览会返回 Tag 与插件包 SHA-256，安装必须两者都吻合（`409 bundle_changed`），预览与安装之间被重打 Tag 的版本混不进来。已发布的 Tag 永远不要挪动，有改动就发新版本。

更新检查最多每 20 小时一次，从不自动升级，只显示角标。直接从 GitHub 安装、又不在社区索引里的插件，经 Git Smart HTTP 检查 Tag，每天最多 5 个仓库。

### 社区发现

给仓库加上 `calends-plugin` topic。Calends 从 CI 生成并签名的 `community-index.json` 展示社区插件（已过滤归档仓库与 fork，已解析最新 Tag，并附带 `revokedIds`）。只有在没配签名索引时才会用实时 GitHub 搜索兜底，而且只在配了 `GITHUB_TOKEN` 或 Node 部署（`install.sh` 或 Docker）上、有人打开插件市场时触发：定时任务从不调用，带刷新锁、1 小时缓存与 `ETag`。搜索框只在本地过滤缓存结果，绝不把你的输入发给 GitHub。社区条目一律带「社区未审核」徽标，与官方插件分区展示，无论仓库怎么自称。

### 官方精选目录提交清单

精选目录在独立仓库 `calends-plugins` 中，用 Ed25519 签名。每个条目是 `{ bundleUrl, bundleSha256, manifest }`；宿主遇到校验不过的条目只跳过这一条、不拒收整份目录，缓存 30 分钟，最多接受 200 个条目与 500 个吊销 ID。去那里提 Pull Request 前，请逐项确认：

- [ ] `validatePluginManifest` 零问题通过，每个资源的哈希都对得上。
- [ ] ID 属于你（反向域名），没有使用保留 ID 或保留前缀。
- [ ] Tag 等于 `manifest.version`，且永远不会挪动。
- [ ] 每个资源小于 256 KiB、整个插件小于 512 KiB，在无 R2 的 Cloudflare 上也能安装。
- [ ] 权限最小化：每个数据投影、写入权限与出站主机都确有用途，并在 README 里说明。
- [ ] 不加载远程代码，不只提供混淆或压缩后的源码，不做追踪。
- [ ] 缺失金额显示为未知、绝不显示为零；不重新实现核心财务合计。
- [ ] `mcpReadable` 集合里没有像是写给 AI 的指令式自由文本。
- [ ] 亮色、暗色、主题包与 390 px 宽的屏幕下都正常。
- [ ] 只在独立实例上用虚构数据测试过。
- [ ] README 写明存了哪些数据、需要哪些权限、如何清除（卸载会删除全部插件存储）。

## 另见

- [`@calends/plugin-sdk`](../packages/plugin-sdk/README.md)：覆盖上述全部内容的 TypeScript 类型与辅助函数。
- [`examples/plugins/`](../examples/plugins/)：每个档位一个示例、官方视图插件 `carpool-bundle` 与 `carpool-calendar`，外加 `resource-ledger` 参考插件。
- [架构说明](../ARCHITECTURE.md)与[自托管指南](self-hosting.zh-CN.md)。
