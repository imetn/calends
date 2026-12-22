# Calends 插件开发手册

[← README](../README.zh-CN.md) | [English](plugins.md) | [`@calends/plugin-sdk`](../packages/plugin-sdk/README.md)

本手册对应插件 API `^1.0`。文中每个数字都取自宿主源码：契约在 [`shared/plugin-contract.ts`](../shared/plugin-contract.ts)，数据投影在 [`shared/plugin-mask.ts`](../shared/plugin-mask.ts)，服务端在 [`worker/plugins/`](../worker/plugins/)，页面桥在 [`app/src/plugins/`](../app/src/plugins/)。手册与代码不一致时以代码为准，欢迎提 issue。

插件从不直接改核心账本。它只读脱敏投影，把自己的数据存进插件存储；要改账本，只能提交提案，由用户在宿主确认卡上逐笔确认。三种部署方式（`install.sh`（systemd）、Docker、Cloudflare Workers）规则完全一致。

## 1. 快速上手与选择档位

| 你想做的                                                             | 档位   | 运行位置                                                       | 扩展点                                                                                                      |
| -------------------------------------------------------------------- | ------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 换配色、加翻译、补充服务预设、把提醒发到聊天软件                     | Tier 1 | 只在宿主内，不含插件代码                                       | `themes`、`locales`、`catalogs`、`webhooks`                                                                 |
| 算一张卡片、给编辑器加一节、做一个带自有数据的完整页面、提交改账提案 | Tier 2 | 沙箱 Worker（卡片）或沙箱 iframe（页面），`connect-src 'none'` | `cards`、`editorSections`、`pages`、`rowActions`、`commands`、`collections`、提案                           |
| 提供汇率、通知渠道、备份位置、导入解析或事件投递                     | Tier 3 | 你自己的 HTTPS 服务器，由宿主发起带 HMAC 签名的请求            | `remote.fxProvider`、`remote.notifyChannel`、`remote.backupStore`、`remote.importerParser`、`remote.outbox` |

能用低档就别用高档。Tier 1 不能读数据、不能写入、不能运行代码。Tier 2 只能读到 `capabilities.data` 授权的内容，且不能联网。Tier 3 与你的服务器通信，每个端点的主机都必须列在 `capabilities.egress` 里。

### 五分钟跑通（Tier 2 页面）

1. 新建一个目录，写 `page.html`：

   ```html
   <main id="app"><p id="out">Loading</p></main>
   <script>
     (async () => {
       const ctx = await calends.getContext();
       const data = await calends.getData();
       document.getElementById('out').textContent = `${(data.subscriptions || []).length} subscriptions on ${ctx.today}`;
       await calends.ui.resize(document.getElementById('app').getBoundingClientRect().height);
     })();
   </script>
   ```

2. 在同一目录写 `bundle.json`，哈希先留空：

   ```json
   {
     "manifest": {
       "id": "dev.example.hello",
       "name": "Hello",
       "version": "0.1.0",
       "api": "^1.0",
       "tier": 2,
       "capabilities": { "data": ["subscriptions:summary"], "contexts": ["app"] },
       "contributes": { "pages": [{ "id": "main", "title": "Hello", "entry": "page.html", "icon": "list" }] },
       "assets": { "page.html": "" }
     }
   }
   ```

3. 用[打包脚本](#生成-bundlejson)填好哈希并嵌入文件，然后打开 **设置 → 插件 → 从文件安装**，选 `bundle.json`。核对权限卡后安装，页面会出现在侧栏的 **插件** 分组下。
4. 改完再跑一次脚本，用同一个版本号重装：本地文件安装时，确认后安装卡会提供重装（见[本地调试](#本地调试与-allowreinstall)）。

完整参考插件见 [`examples/plugins/resource-ledger`](../examples/plugins/resource-ledger/)：集合、批量写入、失效引用、跳转、提示、提案与主题同步，全部在一个 22 KB 的页面里。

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
| `main`         | Tier 2 卡片脚本：`assets` 里的一个 `.js` 路径                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `assets`       | 最多 32 项，路径到小写 SHA-256 十六进制。路径最多 4 段，不含 `..`、`%`、`\`，不以 `/` 开头。类型只认 `js`、`css`、`html`、`json`、`svg`                                                                                                                                                                                                                                                                                                                                    |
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

| 键               | 上限 | 说明                                                                                                                                                                                        |
| ---------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `themes`         | 8    | 只能改 33 个语义颜色令牌，按默认主题校验对比度（正文 4.5，强调色 3.0）                                                                                                                      |
| `locales`        | 40   | 每包最多 5,000 条，每条 2,000 个字符，不含 `<` 与 `>`。安全、权限与审查卡相关的键（`plugins.`、`oauth.`、`connect.`、`security.` 等前缀）不可覆盖                                           |
| `catalogs`       | 4    | 每包最多 500 个服务                                                                                                                                                                         |
| `webhooks`       | 4    | `POST` 或 `PUT`，最多 8 个字段、16 个请求头、8,192 字符的请求体。占位符：`{{digest.*}}`、`{{config.<字段>}}`、`{{secret.<字段>}}`                                                           |
| `cards`          | 8    | 卡位 `overview`、`report`、`detail`、`public.widget`                                                                                                                                        |
| `editorSections` | 4    | 订阅编辑器里按 Schema 渲染的一节，数据存在 `plugin_entity`                                                                                                                                  |
| `pages`          | 4    | `{ id, title, entry, icon? }`，入口是 `.html` 或 `.js` 资源。图标：`chart`、`cal`、`list`、`wallet`、`coins`、`receipt`、`file`、`folder`、`bell`、`leaf`、`globe`、`link`、`users`、`swap` |
| `views`          | 4    | `{ id, slot, title, entry }`；卡位 `family.mode`（家庭页标签里多一个模式）或 `family.view`（合租页网格、列表旁多一个视图）；入口是 `.html` 或 `.js` 资源                                    |
| `rowActions`     | 8    | `{ id, title, page }`，带 `?subId=` 打开你的页面                                                                                                                                            |
| `commands`       | 8    | `{ id, title, page }`，出现在命令面板                                                                                                                                                       |
| `collections`    | 8    | 见[集合声明](#集合声明)                                                                                                                                                                     |
| `remote`         | 各 1 | Tier 3 端点                                                                                                                                                                                 |

卡片、页面、视图、编辑器分节、行操作与命令的 ID 须符合 `^[a-z][a-z0-9-]{0,31}$`。每个实例最多装 20 个插件。

### 图标规范：卡片 Logo 与导航图标分工

Calends 将**彩色卡片 Logo**与**单色导航图标**拆分为两个独立字段，让插件市场有清晰的产品识别度，同时保持侧边栏克制统一：

| 展示位置                                | 清单字段                   | 允许取值                                                                                                                                                                   | 设计与安全约束                                                                                                                                                                                                                                                  |
| --------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 插件市场与「已安装」卡片                | `manifest.icon`            | 随包 `.svg` 资源（须在 `assets` 中声明且 ≤ 16 KiB），或宿主内置白名单 `PLUGIN_ICONS`                                                                                       | 推荐提供正方形彩色圆角 SVG（`viewBox="0 0 64 64"`，主体采用 52×52 / `rx="14"` 圆角方块）提升辨识度；由于 `<img>` 隔离加载不继承宿主 `currentColor`，请选用浅色与深色模式都清晰的配色。禁止远程图片地址、`<script>`、`<foreignObject>`、内联事件属性及星形图标。 |
| 桌面侧边栏、手机「更多」、行操作与 `⌘K` | `contributes.pages[].icon` | 严格限定宿主单色线性图标集 `PLUGIN_PAGE_ICONS`（`chart`、`cal`、`list`、`wallet`、`coins`、`receipt`、`file`、`folder`、`bell`、`leaf`、`globe`、`link`、`users`、`swap`） | 导航区只接受宿主黑白单色图标，自动与 Calends 原生侧栏的线宽、明暗对比及选中实心动画保持一致，不放入彩色图形。用户也可随时在「设置 → 侧边栏」隐藏任意插件页，隐藏后仍可从「已安装」卡片或 `⌘K` 打开。                                                            |

### 稳定与实验扩展点

| 跨全部 `1.x` 宿主稳定                          | 实验性（宿主次版本可能调整）                                                                                                                                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`、`locale`、`catalog`、`notify.webhook` | `card.overview`、`card.report`、`card.detail`、`public.widget`、`editor.section`、`nav.page`、`row.action`、`palette.command`、`proposal`、`fx.provider`、`notify.channel`、`backup.store`、`importer.parser`、`outbox` |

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
- 存储数据的含义变了就递增 `schemaVer`。旧记录保留旧的 `schemaVer`，读取时要做兼容，必要时在页面里迁移。即使库里记录的结构版本比当前声明旧或新，备份照样能恢复。
- **索引不可变。** 对已有的集合 ID，索引字段名与编码族（`s` 对应 string 与 date，`n` 对应 number 与 integer，`b` 对应 boolean）永远不能变：安装时返回 `400 collection_indexes_immutable`，回滚时返回 `409`。要换索引，新建一个集合 ID 再搬数据。
- 移除一个集合、之后又带着索引加回来：只要库里还有更早声明留下的记录（含软删除），就会被拒绝，因为那些记录是按更早的声明编码的。先硬删除残留记录，或换一个新 ID。

### 宿主保留键

`outboxEnabled`、`mcpReadEnabled` 与 `mcpAllowWriteToken` 属于宿主。插件包不得预设（`host_preset_forbidden`），`config` Schema 不得声明（`reserved-key`），通用配置接口会忽略它们，插件代码也永远读不到。它们只能经各自的设置开关修改，恢复备份与更换来源时一律重置为关闭。

## 3. 存储与数据访问

### 选哪种存储

| 存储             | 权限             | 形态                                                      | 上限                          | 适合                                 |
| ---------------- | ---------------- | --------------------------------------------------------- | ----------------------------- | ------------------------------------ |
| `plugin_kv`      | `plugin:kv`      | 键到 JSON 值；键为 `^[A-Za-z0-9_.:-]{1,128}$`，不能全是点 | 每个值 64 KiB，每个插件 1 MiB | 设置、游标、小缓存                   |
| `plugin_entity`  | `plugin:entity`  | 每个插件在每个核心订阅上挂一个 JSON 对象                  | 每个对象 32 KiB               | 在 `editor.section` 里显示的附加字段 |
| `plugin_records` | `plugin:records` | 带 Schema、3 个索引、CAS 与批量写入的类型化集合           | 见[硬性限制](#记录与存储)     | 领域数据：套餐、服务器、成员、流水   |

以上写入都不推进核心账本版本号，插件数据有自己的 `plugin_data_rev`。

### 记录结构与接口

宿主返回的一条记录：

```json
{ "id": "demo-pkg-1", "version": 3, "schemaVer": 1, "data": { "name": "Family plan" }, "createdAt": "...", "updatedAt": "...", "danglingRefs": [] }
```

| 路由                                                                            | 桥接调用                                                              | 说明                                                                  |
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

查询参数（在桥上作为 `filter` 对象传入）：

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

| 状态码 | 代码                  | 页面里看到的消息                          | 含义                             |
| ------ | --------------------- | ----------------------------------------- | -------------------------------- |
| 409    | `write_conflict`      | `record changed elsewhere`                | CAS 检查失败                     |
| 413    | `quota_exceeded`      | `plugin record quota exceeded`            | 超出单插件或全实例配额           |
| 413    | `record_too_large`    | `record too large`                        | 单条记录超过 32 KiB              |
| 429    | `rate_limited`        | `daily record write budget exceeded`      | 本插件今天（UTC）已写满 5,000 次 |
| 400    | `invalid_record`      | `record does not match collection schema` | Schema 校验失败                  |
| 400    | `too_many_operations` | `at most 50 operations`                   | 批量过长                         |

HTTP 调用方拿到 `{ error, code }`。在页面里，桥以 `Error` 拒绝，`message` 就是上表的 `error` 文字，按消息匹配即可。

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

`cron` 包括定时任务与事件投递。`public` 上下文里永远只有 `public:projected` 生效。读取任何数据的 Tier 2 或 Tier 3 插件都会标为高风险（`executable-data-read`），带页面、提案、远程钩子或 MCP 可读集合的插件同样如此。升级时新增投影、上下文、出站主机、风险原因或新的 MCP 可读集合，都会要求用户重新授权（`risk_expansion`）。

## 4. 独立页桥接与视觉融合

`nav.page` 运行在 `/api/plugins/page-boot` 里：这是宿主自写的引导页，装在 `<iframe sandbox="allow-scripts">` 中。你的页面因此处于不透明来源，没有 Cookie、没有同源存储，CSP 为 `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'`。宿主取回入口文件、按清单核对 SHA-256 后，再把源码交给这个帧。

### `window.calends`

| 调用                                                  | 需要                                    | 返回                                                                                                                          |
| ----------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `getContext()`                                        | 无                                      | `{ pluginId, pageId?, slot?, viewId?, subId?, today, locale, theme, tokens }`；视图拿到的是 `slot` 与 `viewId`，没有 `pageId` |
| `getData({ from?, to? })`                             | `capabilities.data`                     | `app` 上下文下按授权生成的投影；`from`、`to`（`YYYY-MM-DD`）限定 `charges` 的时间窗                                           |
| `kv.get(key)`、`kv.set(key, value)`、`kv.delete(key)` | `plugin:kv`                             | 值或 `null`、`true`、`true`                                                                                                   |
| `records.query/get/put/delete/batch`                  | `plugin:records`                        | 见[存储](#记录结构与接口)                                                                                                     |
| `ui.resize(height)`                                   | 无                                      | 夹紧后的 `{ height }`                                                                                                         |
| `ui.toast(message, tone?)`                            | 无                                      | `true`                                                                                                                        |
| `ui.navigate({ subscriptionId })`                     | `subscriptions:summary`                 | `{ ok: true }`                                                                                                                |
| `propose(action, args)` 或 `propose({ steps })`       | `proposal:write`                        | 用户决定后返回 `{ confirmed, results? }`；`results` 按步列出，含新建出的 ID                                                   |
| `proposeBatch(steps)`                                 | `proposal:write`                        | 同 `propose({ steps })`                                                                                                       |
| `ui.attachReceiptFiles(targets)`                      | `proposal:write` 与 `share:collections` | 打开宿主的文件选择卡，把一个文件挂到最多 8 条收款 `{ subId, date, receiptId }` 上（收款日期须对得上），返回 `{ attached }`    |
| `ui.setModal(open)`                                   | 无                                      | `{ ok, visibleTop, visibleHeight, viewportHeight }`：帧内用户看得见的区域，用来把弹窗居中                                     |
| `ui.onModalDismiss(fn)`                               | 无                                      | 弹窗打开期间用户点宿主遮罩或按 Esc 时调用 `fn`；返回取消订阅函数                                                              |

`kvGet` 与 `kvSet` 作为 `kv.get`、`kv.set` 的别名保留。

宿主侧强制的规则（帧内的检查只为尽早报错，父窗口会全部复核）：

- 单次调用 15 秒超时；每个打开的界面最多 16 个挂起调用、每秒最多 20 次（`propose`、`close` 等需要点击许可的操作不计入）。参数序列化后最多 64 KiB。帧卸载时所有挂起调用立即拒绝。
- `ui.resize`：只认有限正数，夹到 `[320, 8000]` px，每帧最多生效一次，变化小于 2 px 不处理。超过 8000 px 时帧内滚动。
- `ui.toast`：去掉控制、零宽与 Bidi 字符，最多 120 个字符，语气只有 `info`、`success`、`warning`（没有 `error`，不带操作按钮），只在页面可见时可发，每秒最多 1 次。提示前会加上插件名，并原地替换你上一条提示。
- `ui.navigate`：每次挂载只能用一次，确认卡打开时拒绝。只会打开存在的非代付订阅，且无论 ID 是否存在都返回 `{ ok: true }`，无法用来探测 ID。详情页打开后 500 ms 内忽略点击、触摸与回车，防止时机型点击劫持。
- `propose`：同一时间只开一张确认卡；只允许 `create_subscription`、`update_subscription`、`record_payment`、`record_receivable`、`set_share` 与 `save_share_member`（不含删除）。一个批次 1 到 8 步，在同一份草稿上按顺序预演，确认时一起写入，要么全成要么全不成；请求体最多 32 KiB。除 `create_subscription` 外都要传订阅的精确 `id`；成员按 ID 或唯一的同名认，名册人员只认 ID；代付订阅不可见。`set_share` 只能把角色设为 `owner`，不能用在你只是参与的合租上，`rule_from` 不得早于今天，`seats` 不得少于在座成员加车主，`since` 与 `collect_from` 只能在还没设过时设置；`save_share_member` 不得传 `id`、`null` 或空白文字，更新已有成员只接受 `fee`、`fee_currency`、`bill_every`、`follow_rule` 与不早于今天的 `fee_from`。`record_receivable` 只记合租收款（不许 `kind: 'proxy'`、不许 `person`），`update_subscription` 不得设 `shift_billing`。提案失败时只返回固定错误码（`invalid_proposal`、`not_found`、`action_forbidden`、`proposal_scope`、`rate_limited` 等），不带任何账本文字。每个插件每小时最多 20 个提案、30 次失败请求，每个 10 分钟后失效；预演后涉及的订阅若有改动，确认会失败。确认卡逐步显示宿主自己 dry run 出的差异，绝不显示你的文字，合租的每项改动与本批将新建的名册人员都会列出。创建提案的请求 15 秒超时，等待用户确认不计时。
- `ui.setModal(true)`：宿主用 `--backdrop` 盖住帧外的全部区域，把帧提到工具栏之上、去掉帧的圆角并锁住背后页面的滚动，你自己的遮罩（用 `var(--backdrop)`）和宿主的拼成一整块。窗口尺寸变化后再调一次可刷新可见区域；`ui.setModal(false)`、卸载或崩溃都会全部复原。宿主的确认卡或选图卡打开时，宿主外围遮罩自动让开，两层不叠加。
- `ui.attachReceiptFiles`：文件由用户在宿主卡片里选，插件拿不到文件内容。一起挂上的几条收款在查重时算同一张凭证，一张截图对应多位成员不会被标成重复凭证。

### 主题令牌

宿主从自己的根元素读取计算值，用 `style.setProperty` 推送到你页面的 `:root`：

| 分组 | 令牌                                                                    |
| ---- | ----------------------------------------------------------------------- |
| 表面 | `--bg`、`--bg-elevated`、`--surface`、`--sidebar`、`--card`、`--card-2` |
| 文字 | `--label`、`--label-2`、`--label-3`、`--ink`、`--on-ink`                |
| 线条 | `--line`、`--sep`                                                       |
| 强调 | `--accent`、`--accent-solid`、`--orange`、`--green`、`--red`            |
| 填充 | `--fill`、`--fill-2`、`--gray-7`、`--gray-8`、`--gray-9`、`--backdrop`  |
| 未付 | `--unpaid-hatch`、`--unpaid-line`、`--unpaid-border`                    |
| 金额 | `--gain`、`--loss`（跟随用户的红涨绿跌偏好）                            |
| 圆角 | `--radius-sm`、`--radius-md`、`--radius-lg`、`--radius-pill`、`--r`     |
| 字体 | `--font-sans`、`--font-mono`                                            |

值里含 `url(`、`var(`、`@import`、`expression(`、`;`、`{`、`}`、`<`、`>`、`\` 或控制字符的一律丢弃，超过 300 个字符的也丢弃。CSS 里请写带兜底的 `background: var(--card, #f9f9f9)`。用户切换亮暗、主题包或涨跌配色时，宿主会重推新值、更新 `getContext().tokens`，并派发带 `detail: { theme, tokens }` 的 `calends:theme` 事件。

### 禁用了什么、为什么

| 禁用                                                                   | 原因                                                                          |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `fetch()`、XHR、WebSocket、EventSource                                 | `connect-src 'none'`：账本数据不能经你的页面离开设备                          |
| `RTCPeerConnection` 等 WebRTC 接口                                     | WebRTC 能绕过 `connect-src`；引导脚本在你的代码运行前就删除并锁死它们         |
| 外链 `<script src>`、`<link>`、`<base>`、`<meta http-equiv>`、`<form>` | 挂载前移除；只运行你打包并核对过哈希的源码                                    |
| 任何时候创建的 `<iframe>`、`<frame>`、`<object>`、`<embed>`            | 嵌套帧会拿到一份带完整 WebRTC 的新 window；创建时直接抛错，插入的节点立即移除 |
| `localStorage`、`sessionStorage`、IndexedDB、Cookie                    | 不透明来源没有持久存储；请用 `kv` 或 `records`                                |
| 远程字体与图片                                                         | 只允许 `data:` 与 `blob:` 地址                                                |

页面里的 `Cmd+K`/`Ctrl+K` 与 `Esc` 会转交给宿主。

### 沙箱 Worker 里的卡片

卡片运行在 `/api/plugins/sandbox-boot`（`sandbox="allow-scripts"`、`connect-src 'none'`）里的 Web Worker 中。宿主依次尝试 `blob:` Worker、`data:` Worker，最后是锁死的 `/api/plugins/worker-host` 页面里的 `data:` Worker。都起不来时卡片按失败关闭并显示错误；插件代码在任何情况下都不会在页面主线程上运行。Worker 里的 `fetch`、`XMLHttpRequest`、`WebSocket`、`importScripts`、`indexedDB`、`caches`、嵌套 `Worker` 等全局对象都已删除。

## 5. 硬性限制与安全约束速查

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

### 沙箱与桥接

| 限制          | 数值                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 卡片计算      | 每次 500 ms，超时即终止 Worker；连续 3 次失败后本次会话内熔断                                                                  |
| 卡片输出      | `CardSpec` 32 KiB、嵌套 8 层、20 行或 20 项、趋势 366 个点、每页 4 张、标题 60 个字符、文字 160 个字符；Worker 原始回复 64 KiB |
| 桥接调用超时  | 15 秒                                                                                                                          |
| 挂起调用      | 16                                                                                                                             |
| 每秒调用      | 20                                                                                                                             |
| 调用参数      | 64 KiB                                                                                                                         |
| 提示          | 每秒 1 次，120 个字符                                                                                                          |
| `ui.resize`   | `[320, 8000]` px                                                                                                               |
| `ui.navigate` | 每次挂载 1 次，之后 500 ms 点击屏蔽                                                                                            |
| 页面握手      | 10 秒，超时显示重试                                                                                                            |
| 提案          | 每个插件每小时 20 个，有效期 10 分钟，参数 16 KiB                                                                              |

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

### 吊销、防降级、换来源与回滚

- **吊销**：官方签名目录与签名社区索引都带 `revokedIds`。被吊销的插件不能安装、预览、升级、回滚或重新启用，资源不再下发，不能提交提案、同步汇率、解析导入或发布公开快照，也不能打开 MCP 读取与事件投递（`403 plugin_revoked`）；它的 MCP 工具与事件投递立即停止。
- **防降级**：升级必须严格更高（`409 version_not_newer`）。
- **换来源**：来源键为 `official`、`local`、`github:<owner>/<repo>`（小写，忽略 Tag）或 `registry:<origin><path>`。用另一来源的包替换已装插件需要显式同意（`409 source_conflict`），之后会清掉宿主授权（`mcpReadEnabled`、`mcpAllowWriteToken`、`outboxEnabled`）、已存密钥与待发事件。
- **回滚**：每次版本变化都把上一版本的元数据存进单个槽位。`GET /api/plugins/:id/rollback/preview` 报告风险、缺失资源与库里更新的 `schemaVer`；`POST /api/plugins/:id/rollback` 带 `{ expectedCurrentVersion, acceptRiskExpansion? }` 原子切回并清空槽位。资源缺失时返回 `409 rollback_assets_missing`。

## 6. 最佳实践与反模式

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
- 桥返回 `rate limited` 或 `too many pending calls`：去抖并等待调用完成，不要在循环里狂发。
- 提示每秒只能发 1 次；主要反馈请放在页面内的状态行。

### 本地调试与 allowReinstall

只有已装副本与新包都来自本地文件时，才允许重装同版本或更低版本。**从文件安装** 会显示更新确认卡，确认后发送 `allowReinstall: true`；`POST /api/plugins/install` 接受同一个参数。你的记录、KV、扩展数据、设置与密钥都会保留。发布前记得升版本号：从 GitHub、签名目录与官方目录安装时一律不允许重装。

开发时请用一个独立的测试实例和虚构数据，绝不要把实验中的插件装到真实账本上。

### 页面

- `ui.resize` 量你的内容元素，不要量带 `min-height: 100vh` 的 `document.body`：iframe 变高、视口跟着变高，高度永远停不下来。
- 用 `textContent` 构建 DOM；即使在沙箱里，也不要把记录数据变成标记。
- 如果你用令牌值算过什么，在 `calends:theme` 时重新渲染。

## 7. 打包、GitHub 发布与社区收录

### 插件包格式

```json
{ "manifest": { "...": "...", "assets": { "page.html": "<sha256 hex>" } }, "assets": { "page.html": "<文件原文>" } }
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
