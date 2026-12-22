# Building Calends plugins

[← README](../README.md) | [简体中文](plugins.zh-CN.md) | [`@calends/plugin-sdk`](../packages/plugin-sdk/README.md)

This handbook covers plugin API `^1.0`. Every number below comes from the host source: the contract in [`shared/plugin-contract.ts`](../shared/plugin-contract.ts), the data projections in [`shared/plugin-mask.ts`](../shared/plugin-mask.ts), the Worker side in [`worker/plugins/`](../worker/plugins/) and the page bridge in [`app/src/plugins/`](../app/src/plugins/). When this guide and the code disagree, the code wins; please open an issue.

Plugins never change the core ledger directly. They read masked projections, keep their own data in plugin storage, and can only propose ledger changes that the user confirms one by one in a host sheet. The same rules apply on all three deployments: `install.sh` (systemd), Docker and Cloudflare Workers.

## 1. Quick start and choosing a tier

| You want to                                                                                        | Tier | Runs where                                                                 | Extension points                                                                                            |
| -------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Recolor the app, translate it, add service presets or send reminders to a chat app                 | 1    | Host only, no plugin code                                                  | `themes`, `locales`, `catalogs`, `webhooks`                                                                 |
| Compute a card, add an editor section, ship a full page with its own data, or propose ledger edits | 2    | Sandboxed Worker (cards) or sandboxed iframe (pages), `connect-src 'none'` | `cards`, `editorSections`, `pages`, `rowActions`, `commands`, `collections`, proposals                      |
| Provide exchange rates, a notification channel, a backup target, an importer or an event feed      | 3    | Your HTTPS server, called by the host with HMAC-signed requests            | `remote.fxProvider`, `remote.notifyChannel`, `remote.backupStore`, `remote.importerParser`, `remote.outbox` |

Pick the lowest tier that works. Tier 1 cannot read data, write anything or run code. Tier 2 reads only what its `capabilities.data` grants and cannot reach the network. Tier 3 talks to your server and every endpoint host must be listed in `capabilities.egress`.

### Five minute starter (Tier 2 page)

1. Create a folder with `page.html`:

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

2. Next to it, write `bundle.json` with an empty hash:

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

3. Fill in hashes and embed the files with the [packaging script](#generating-bundlejson), then open **Settings → Plugins → Install from file** and pick `bundle.json`. Review the permission card and install. The page shows up under **Plugins** in the sidebar.
4. Edit, run the script again and reinstall the same version: for local files the install sheet offers a reinstall after you confirm (see [local iteration](#local-iteration-with-allowreinstall)).

The full reference plugin is [`examples/plugins/resource-ledger`](../examples/plugins/resource-ledger/): collections, batches, dangling references, navigation, toasts, proposals and theme sync in one 22 KB page.

## 2. Manifest reference and the `1.x` compatibility policy

### Top-level fields

| Field          | Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | `^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$`, no `..`. Reserved IDs (`calends`, `core`, `api`, `public`, `catalog`, `install`, `entity`, `rev` and others) and prefixes `calends.`, `core.`, `builtin.`, `official.`, `system.`, `admin.` are rejected. A reverse domain such as `dev.yourname.tool` is a good choice.                                                                                                                                                                                                                                                 |
| `name`         | 1 to 60 characters, no control, bidi or zero-width characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `version`      | Strict SemVer 2.0.0, see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `api`          | Caret or exact range compatible with host API `1.0`: `^1`, `^1.0`, `^1.0.0`, `1.0`, `1.0.0`. `>=`, `~`, `*`, `\|\|` are rejected                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tier`         | `1`, `2` or `3`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `description`  | Optional, up to 280 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `author`       | Optional, up to 60 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `homepage`     | Optional public `https://` URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `icon`         | Optional plugin logo: a built-in name from `PLUGIN_ICONS` (`chart`, `cal`, `list`, `wallet`, `coins`, `receipt`, `file`, `folder`, `bell`, `leaf`, `globe`, `link`, `users`, `swap`, `shapes`, `chart-pie`, `waves`, `import`, `layers`, `sliders`, `tag`, `wrench`), or a bundled `.svg` asset listed in `assets` (≤ 16 KiB, rendered strictly inside an isolated `<img>` with `sandbox` CSP; remote image URLs are rejected). Pure Tier 1 plugins with no other assets should prefer a built-in icon so backups restore cleanly without asset reinstallation |
| `capabilities` | `{ data, writes, contexts, egress }`, see below. Omitted means no data, no writes, `contexts: ['app']`, no egress                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `contributes`  | At least one contribution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `main`         | Tier 2 card script: a `.js` path listed in `assets`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `assets`       | Up to 32 entries, path to lowercase SHA-256 hex. Paths: up to 4 segments, no `..`, `%`, `\` or leading `/`. Types: `js`, `css`, `html`, `json`, `svg`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `config`       | Optional JSON Schema (`type: 'object'`) for plugin settings. May not declare the reserved host keys                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Unknown top-level, capability, contribution, collection, theme and schema keys are rejected, not ignored.

### Capabilities

| Key        | Values                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`     | `overview:summary`, `subscriptions:summary`, `subscriptions:charges`, `methods:summary`, `fx:rates`, `public:projected`, `people:summary`, `share:summary`, `share:collections` |
| `writes`   | `plugin:kv`, `plugin:entity`, `plugin:records`, `proposal:write`                                                                                                                |
| `contexts` | `app`, `public`, `cron`                                                                                                                                                         |
| `egress`   | Up to 16 exact `https://host` origins: lowercase, no path, port, wildcard, IP literal, `localhost` or private suffix (`.local`, `.internal`, `.lan`, `.home`, `.arpa`)          |

Tier rules: Tier 1 may not declare `data` or `writes`, and may only declare `egress` together with webhooks. `contributes.remote` requires Tier 3 and every endpoint host in `egress`. A fixed webhook URL must also have its origin in `egress`. `collections` require `writes: ['plugin:records']`. A `public.widget` card requires `contexts` to include `public`. A plugin whose only context is `public` may only request `public:projected`, and `people:summary`, `share:summary` and `share:collections` require the `app` context.

### Contributions and their limits

| Key              | Max    | Notes                                                                                                                                                                                                   |
| ---------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `themes`         | 8      | Colors only, from 33 semantic tokens. Contrast is checked (body text 4.5, accent 3.0) against the default theme                                                                                         |
| `locales`        | 40     | Up to 5,000 messages, 2,000 characters each, no `<` or `>`. Security, permission and review keys (`plugins.`, `oauth.`, `connect.`, `security.` and others) cannot be overridden                        |
| `catalogs`       | 4      | Up to 500 services each                                                                                                                                                                                 |
| `webhooks`       | 4      | `POST` or `PUT`, up to 8 fields, 16 headers, 8,192 character body. Placeholders: `{{digest.*}}`, `{{config.<field>}}`, `{{secret.<field>}}`                                                             |
| `cards`          | 8      | Slots `overview`, `report`, `detail`, `public.widget`                                                                                                                                                   |
| `editorSections` | 4      | A schema rendered inside the subscription editor, stored in `plugin_entity`                                                                                                                             |
| `pages`          | 4      | `{ id, title, entry, icon? }`; entry is an `.html` or `.js` asset. Icons: `chart`, `cal`, `list`, `wallet`, `coins`, `receipt`, `file`, `folder`, `bell`, `leaf`, `globe`, `link`, `users`, `swap`      |
| `views`          | 4      | `{ id, slot, title, entry }`; slot `family.mode` (an extra mode in the Family tabs) or `family.view` (an extra view next to grid and list on the shared plans page); entry is an `.html` or `.js` asset |
| `rowActions`     | 8      | `{ id, title, page }`; opens your page with `?subId=`                                                                                                                                                   |
| `commands`       | 8      | `{ id, title, page }`; listed in the command palette                                                                                                                                                    |
| `collections`    | 8      | See [collections](#collections-declaration)                                                                                                                                                             |
| `remote`         | 1 each | Tier 3 endpoints                                                                                                                                                                                        |

Contribution IDs (cards, pages, views, sections, actions, commands) match `^[a-z][a-z0-9-]{0,31}$`. An instance holds at most 20 plugins.

### Icons: card logo vs navigation icon

Calends separates **colorful card logos** from **monochrome navigation icons** so marketplace cards stay recognizable while the sidebar stays calm and consistent:

| Surface                                                      | Manifest field             | Allowed values                                                                                                                                                                             | Guidelines                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin Marketplace and Installed cards                       | `manifest.icon`            | A bundled `.svg` asset (listed in `assets`, ≤ 16 KiB) or a built-in name from `PLUGIN_ICONS`                                                                                               | Prefer a square colorful rounded SVG (`viewBox="0 0 64 64"`, e.g. a 52×52 rounded square with `rx="14"`) for strong identity. Isolated `<img>` SVGs do not inherit CSS `currentColor`, so pick colors that work on both light and dark surfaces. Remote image URLs, `<script>`, `<foreignObject>`, inline event handlers and star/sparkle marks are rejected. |
| Desktop sidebar, mobile "More", row actions and `⌘K` palette | `contributes.pages[].icon` | Strictly the host monochrome line-icon set (`PLUGIN_PAGE_ICONS`: `chart`, `cal`, `list`, `wallet`, `coins`, `receipt`, `file`, `folder`, `bell`, `leaf`, `globe`, `link`, `users`, `swap`) | Never ship colorful graphics for navigation. Using the host monochrome set automatically matches Calends stroke weight, light/dark contrast and active-fill transitions. Users can also hide any plugin page from the sidebar under **Settings → Sidebar** and still open it from the Installed card or `⌘K`.                                                 |

### Stable and experimental extension points

| Stable across all `1.x` hosts                  | Experimental (may change in a minor host release)                                                                                                                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`, `locale`, `catalog`, `notify.webhook` | `card.overview`, `card.report`, `card.detail`, `public.widget`, `editor.section`, `nav.page`, `row.action`, `palette.command`, `proposal`, `fx.provider`, `notify.channel`, `backup.store`, `importer.parser`, `outbox` |

`1.x` compatibility promise: within `1.x` the host never removes a stable extension point, never tightens a stable limit in a way that rejects a previously valid stable bundle, and never changes the meaning of a capability. Experimental points may gain fields or change shape in a minor release; when that happens the host skips the incompatible entry (for example in the signed registry) instead of failing the whole catalog. Breaking changes to stable points require API `2.0`, which `^1.0` plugins will not match.

### Versions: strict SemVer 2.0.0

`version` must be `MAJOR.MINOR.PATCH` with an optional prerelease (`1.3.0-beta.1`):

- No build metadata (`+build`), no leading `v`, no leading zeros (`01.0.0`, `1.0.0-01`), no empty identifiers (`1.0.0-..`).
- Each numeric part up to 6 digits, prerelease up to 32 characters, the whole string up to 64.
- Ordering follows SemVer section 11: `1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-beta.2 < 1.0.0-beta.10 < 1.0.0-rc.1 < 1.0.0`.

Upgrades must be strictly newer. A same or lower version returns `409 version_not_newer`, except for a local file reinstall or a same-bundle repair. `compareSemver` and `isStrictSemver` in the SDK use exactly the host rules.

### Collections declaration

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

- `id`: `^[a-z][a-z0-9_-]{0,31}$`; `batch` is reserved.
- Record IDs: `^[A-Za-z0-9_-]{1,64}$`.
- `schemaVer`: integer from 1 to 1,000,000, default 1. Every written record carries it.
- `schema`: the interpreted JSON Schema subset below, top-level `type: 'object'`.
- `indexes`: up to 3 top-level properties of type `string`, `date`, `number`, `integer` or `boolean`. They map in order to `idx1`, `idx2`, `idx3`.
- `refs.subscriptionIdFields`: up to 4 properties of type `string` or array of `string` that hold core subscription IDs. A record may reference at most 50 IDs.
- `mcpReadable`: default `false`. When `true`, every property name at every depth must match `^[a-zA-Z_][a-zA-Z0-9_]{0,47}$`.

Schema subset: `type` (`boolean`, `integer`, `number`, `string`, `date`, `object`, `array`), `format: 'date'`, `enum` (up to 100 values), `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `required`, `properties` (up to 64 per object), `items`, `additionalProperties: false`, `title` and `description` (200 characters), `default` (4 KiB). Nesting is limited to 8 levels. `pattern`, `$ref`, `$defs` and any unknown keyword are rejected: the host never treats a constraint it does not understand as checked.

### Collection evolution rules

- Adding a collection, adding optional properties and loosening constraints are safe.
- Bump `schemaVer` when the meaning of stored data changes. Old rows keep their old `schemaVer`; read them defensively and migrate in your page if you need to. Backups restore even when stored rows are older or newer than the declared schema.
- **Indexes are immutable.** For an existing collection ID, the index field names and their encoding family (`s` for string and date, `n` for number and integer, `b` for boolean) can never change: `400 collection_indexes_immutable` on install, `409` on rollback. To index differently, create a new collection ID and copy the rows.
- Removing a collection and adding it back later with indexes is rejected while rows from the earlier declaration still exist (including soft-deleted ones), because those rows were encoded under the earlier declaration. Hard-delete the leftover rows first, or pick a new ID.

### Reserved host keys

`outboxEnabled`, `mcpReadEnabled` and `mcpAllowWriteToken` belong to the host. A bundle may not preset them (`host_preset_forbidden`), a `config` schema may not declare them (`reserved-key`), the generic config API ignores them and plugin code never sees them. They change only through their own settings switches, and are reset to off on restore and on a source change.

## 3. Storage and data access

### Picking a store

| Store            | Scope            | Shape                                                             | Limits                                  | Use it for                                       |
| ---------------- | ---------------- | ----------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------ |
| `plugin_kv`      | `plugin:kv`      | Key to JSON value; keys `^[A-Za-z0-9_.:-]{1,128}$`, not only dots | 64 KiB per value, 1 MiB per plugin      | Settings, cursors, small caches                  |
| `plugin_entity`  | `plugin:entity`  | One JSON object per plugin per core subscription                  | 32 KiB per object                       | Extra fields shown in an `editor.section`        |
| `plugin_records` | `plugin:records` | Typed collections with schema, 3 indexes, CAS and batches         | See [hard limits](#records-and-storage) | Domain data: packages, servers, members, entries |

None of these writes advance the core ledger revision. Plugin data has its own `plugin_data_rev`.

### Record shape and API

A record as returned by the host:

```json
{ "id": "demo-pkg-1", "version": 3, "schemaVer": 1, "data": { "name": "Family plan" }, "createdAt": "...", "updatedAt": "...", "danglingRefs": [] }
```

| Route                                                                           | Bridge call                                                           | Notes                                                                   |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `GET /api/plugins/:id/records/:collection?...`                                  | `calends.records.query(collection, filter)`                           | Returns `{ records, nextCursor }`                                       |
| `GET /api/plugins/:id/records/:collection/:recordId`                            | `calends.records.get(collection, id)`                                 | Soft-deleted rows return 404                                            |
| `PUT /api/plugins/:id/records/:collection/:recordId`                            | `calends.records.put(collection, id, data, expectedVersion?)`         | Body `{ data, expectedVersion? }`, up to 128 KiB. Returns `{ version }` |
| `DELETE /api/plugins/:id/records/:collection/:recordId?expectedVersion=&hard=1` | `calends.records.delete(collection, id, { expectedVersion?, hard? })` | Returns `{ version, deleted }`                                          |
| `POST /api/plugins/:id/records/batch`                                           | `calends.records.batch(ops)`                                          | Body `{ ops }`, up to 512 KiB. Returns `{ versions }`                   |

Writes require the plugin to be enabled. Every `put` is validated against the collection schema and rebuilt field by field. Properties the schema does not declare are kept after sanitizing (no `__proto__`, depth up to 8) unless `additionalProperties: false` rejects them.

### Typed, order-preserving indexes

Index values are stored with a type prefix so that `1` and `"1"` never collide and numbers sort numerically:

| Type                | Encoding                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `string`, `date`    | `s:<value>`; a value over 128 UTF-8 bytes fails with `400 index_value_too_long` (never truncated)                                            |
| `boolean`           | `b:0` or `b:1`                                                                                                                               |
| `number`, `integer` | `n:<16 hex digits>`: IEEE-754 big-endian, negative values bit-inverted, non-negative values sign-flipped, so text order equals numeric order |

A missing or `null` index property is stored as no index value; such rows do not match index filters.

Query parameters (pass them as the `filter` object on the bridge):

- `idx1`, `idx2`, `idx3`: exact match. Pass the plain value; the host encodes it with the index type (`true`/`false`/`1`/`0` for booleans, numbers as text).
- `idx1Gte`, `idx1Lte`: inclusive range on the first index, for dates and amounts.
- `sort`: `updated_desc` (default), `updated_asc`, `idx1_asc`, `idx1_desc`. Index sorts only return live rows with a non-empty `idx1`.
- `limit`: default 50, max 100.
- `cursor`: the previous page's `nextCursor`. Cursors are keyset cursors over `(sort key, record id)`, so rows sharing a timestamp are never skipped or repeated.
- `includeDeleted`: include soft-deleted rows (only with `updated_*` sorts).

Put the field you filter by range first in `indexes`.

### Row-level CAS and atomic batches

`expectedVersion` controls concurrency:

| Value   | Meaning                                                         |
| ------- | --------------------------------------------------------------- |
| omitted | No check, last write wins                                       |
| `0`     | The record must not exist (a soft-deleted row counts as absent) |
| `n`     | The live record must currently be at version `n`                |

A batch holds up to 50 ops, each `{ op: 'put', collection, recordId, data, expectedVersion? }` or `{ op: 'delete', collection, recordId, expectedVersion?, hard? }`. The same `(collection, recordId)` may appear only once (`400 duplicate_batch_key`). The whole batch is one database transaction: any failed CAS, quota or budget check rolls back every op.

| Status | Code                  | Message seen by a page                    | Meaning                                  |
| ------ | --------------------- | ----------------------------------------- | ---------------------------------------- |
| 409    | `write_conflict`      | `record changed elsewhere`                | A CAS check failed                       |
| 413    | `quota_exceeded`      | `plugin record quota exceeded`            | Per-plugin or instance quota             |
| 413    | `record_too_large`    | `record too large`                        | A single record over 32 KiB              |
| 429    | `rate_limited`        | `daily record write budget exceeded`      | 5,000 writes for this plugin today (UTC) |
| 400    | `invalid_record`      | `record does not match collection schema` | Schema validation failed                 |
| 400    | `too_many_operations` | `at most 50 operations`                   | Batch too long                           |

HTTP clients get `{ error, code }`. Inside a page, the bridge rejects with an `Error` whose `message` is the `error` text above, so match on the message.

### Soft delete, revival and hard delete

- A plain delete is soft: the row stays, its `version` goes up and it is hidden from reads. **Soft-deleted rows still count toward the quota.**
- Writing a record that is soft-deleted revives it: `deleted_at` is cleared, `version` keeps counting up from the old row (no ABA), and `createdAt` is reset.
- `hard: true` removes the row and releases its rows and bytes from the quota at once.
- Backups export live rows only.

### Dangling references

When a collection declares `refs.subscriptionIdFields` and the plugin holds `subscriptions:summary`, every read adds `danglingRefs`: the referenced IDs that no longer exist or point to a proxy subscription. It is computed at read time and never stored, so it cannot conflict with your writes and reveals nothing beyond the IDs you already stored. Without the scope, `danglingRefs` is absent.

### Data scopes (`maskForPlugin`)

Plugins only receive fields that `maskForPlugin` builds explicitly. Proxy subscriptions (paid on behalf of someone else) never leave the host.

| Scope                   | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `app` | `cron` | `public` | Risk                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ | -------- | ------------------------ |
| `overview:summary`      | `overview`: base currency, today, counts, `monthly` (`null` when a rate is missing)                                                                                                                                                                                                                                                                                                                                                                                                                                                             | yes   | yes    | no       | Low                      |
| `subscriptions:summary` | `subscriptions`: id, name, category, tags, current price, currency, cycle, status, dates, region, method id, `shared`                                                                                                                                                                                                                                                                                                                                                                                                                           | yes   | yes    | no       | Medium                   |
| `subscriptions:charges` | `charges`: amount, currency, date, projected, kind. Default window is the last 365 days, at most 3 years and 5,000 rows (`chargesTruncated`)                                                                                                                                                                                                                                                                                                                                                                                                    | yes   | yes    | no       | Medium                   |
| `methods:summary`       | `methods`: id, name, kind, currency, region                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | yes   | yes    | no       | Medium                   |
| `fx:rates`              | `fx`: base, rates, fetchedAt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | yes   | yes    | no       | Low                      |
| `public:projected`      | `public`: the same masked state as the public page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | yes   | yes    | yes      | Low                      |
| `people:summary`        | `people`: id, name, `hasAvatar`. People who appear only in proxy subscriptions are excluded                                                                                                                                                                                                                                                                                                                                                                                                                                                     | yes   | no     | no       | High (`member-pii-read`) |
| `share:summary`         | `shares`: subscription id, role, seats, member counts, rule currency and period                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | yes   | no     | no       | Medium                   |
| `share:collections`     | `shareCollections`: per member status, currency, `pendingAmount`, `paidCount`, `fee`, `feeCurrency`, `billEvery`, `joined`, `left`, `paidThrough`, `dueFor`, up to 60 recent `receipts` (`{ id, date, amount, currency, periods?, hasFile? }`) and `receiptsTruncated` (`true` when older receipts in the window were left out); `hasFile` is `true` or `false` when the host has the file list and absent otherwise; no notes or contacts. Values that cannot be computed are `null`, and a member without fee data is `owed`, never `settled` | yes   | no     | no       | High (`member-pii-read`) |

`cron` covers scheduled work and event delivery. In the `public` context only `public:projected` ever applies. A Tier 2 or 3 plugin that reads any data is flagged high risk (`executable-data-read`), as is any plugin with pages, proposals, remote hooks or MCP-readable collections. Adding a scope, a context, an egress host, a risk reason or a newly MCP-readable collection in an upgrade forces the user to approve again (`risk_expansion`).

## 4. Page bridge and visual integration

A `nav.page` runs inside `/api/plugins/page-boot`, a host-written page loaded in an `<iframe sandbox="allow-scripts">`. That gives your page an opaque origin with no cookies, no same-origin storage and this CSP: `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'`. The host fetches your entry, checks its SHA-256 against the manifest and posts the source into the frame.

### `window.calends`

| Call                                                  | Needs                                    | Resolves with                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getContext()`                                        | nothing                                  | `{ pluginId, pageId?, slot?, viewId?, subId?, today, locale, theme, tokens }`; views get `slot` and `viewId` instead of `pageId`                      |
| `getData({ from?, to? })`                             | `capabilities.data`                      | The projection for your grants in the `app` context. `from` and `to` (`YYYY-MM-DD`) bound `charges`                                                   |
| `kv.get(key)`, `kv.set(key, value)`, `kv.delete(key)` | `plugin:kv`                              | value or `null`, `true`, `true`                                                                                                                       |
| `records.query/get/put/delete/batch`                  | `plugin:records`                         | See [storage](#record-shape-and-api)                                                                                                                  |
| `ui.resize(height)`                                   | nothing                                  | `{ height }` after clamping                                                                                                                           |
| `ui.toast(message, tone?)`                            | nothing                                  | `true`                                                                                                                                                |
| `ui.navigate({ subscriptionId })`                     | `subscriptions:summary`                  | `{ ok: true }`                                                                                                                                        |
| `propose(action, args)` or `propose({ steps })`       | `proposal:write`                         | `{ confirmed, results? }` after the user decides; `results` lists each step with any created ids                                                      |
| `proposeBatch(steps)`                                 | `proposal:write`                         | Same as `propose({ steps })`                                                                                                                          |
| `ui.attachReceiptFiles(targets)`                      | `proposal:write` and `share:collections` | Opens a host file picker; one file is attached to up to 8 receipts `{ subId, date, receiptId }` (the receipt date must match). Returns `{ attached }` |
| `ui.setModal(open)`                                   | nothing                                  | `{ ok, visibleTop, visibleHeight, viewportHeight }`: the part of your frame the user can see, for centering a dialog                                  |
| `ui.onModalDismiss(fn)`                               | nothing                                  | Calls `fn` when the user clicks the host backdrop or presses Escape while your modal is open; returns an unsubscribe function                         |

`kvGet` and `kvSet` remain as aliases of `kv.get` and `kv.set`.

Host-enforced rules (the frame's own checks are only early errors; the parent re-checks everything):

- Each call times out after 15 s; each open surface may have at most 16 pending calls and make 20 calls per second (calls that need a click permit, such as `propose` and `close`, are not counted). Arguments are capped at 64 KiB once serialized. Unloading the frame rejects every pending call.
- `ui.resize`: finite positive numbers, clamped to `[320, 8000]` px, applied at most once per frame and ignored for changes under 2 px. Past 8000 px the frame scrolls.
- `ui.toast`: control, zero-width and bidi characters are stripped, up to 120 characters, tones `info`, `success`, `warning` only (no `error`, no action buttons), only while the page is visible, at most 1 per second. The toast is prefixed with your plugin name and replaces your previous toast.
- `ui.navigate`: once per page mount, refused while a proposal sheet is open. It only opens an existing non-proxy subscription and always answers `{ ok: true }`, so it cannot be used to probe IDs. The detail view ignores clicks, taps and Enter for 500 ms after opening to prevent click-jacking.
- `propose`: one sheet at a time; `create_subscription`, `update_subscription`, `record_payment`, `record_receivable`, `set_share` and `save_share_member` only (no deletes). A batch has 1 to 8 steps, previewed in order on the same draft and written together or not at all; the request body is at most 32 KiB. Except for `create_subscription`, pass the subscription's exact `id`; members are matched by id or a unique exact name, roster people by id only. Proxy subscriptions are invisible. `set_share` may only set role `owner` on a plan you do not merely join, with `rule_from` not in the past, `seats` not below the members aboard plus the owner, and `since` / `collect_from` only while unset; `save_share_member` may not pass an `id`, `null` or blank text, and updating an existing member accepts only `fee`, `fee_currency`, `bill_every`, `follow_rule` and a `fee_from` not in the past. `record_receivable` records shared-plan receipts only (no `kind: 'proxy'`, no `person`), and `update_subscription` may not set `shift_billing`. A failed proposal rejects with a fixed code (`invalid_proposal`, `not_found`, `action_forbidden`, `proposal_scope`, `rate_limited`, ...) and no ledger text. At most 20 proposals and 30 failed requests per plugin per hour; each expires after 10 minutes, and confirming fails if any touched subscription changed since the preview. The sheet shows the host's own dry-run diff for every step, never your text, including each sharing change and any roster people the batch will create. The create request times out after 15 s; waiting for the user does not.
- `ui.setModal(true)`: the host dims everything outside your frame with `--backdrop`, raises the frame above its toolbar, removes the frame's corner radius and stops the page behind from scrolling, so your own backdrop (use `var(--backdrop)`) and the host's join into one. Call it again after a resize to refresh the visible area; `ui.setModal(false)`, an unmount or a crash restores everything. While a host proposal or file sheet is open the host backdrop steps aside so the two never stack.
- `ui.attachReceiptFiles`: the user picks the file in a host sheet; the plugin never sees its bytes. Receipts attached together count as one receipt for duplicate checks, so one screenshot covering several members is not flagged as a reused receipt.

### Theme tokens

The host reads computed values from its own root and pushes these tokens to your page's `:root` with `style.setProperty`:

| Group    | Tokens                                                                  |
| -------- | ----------------------------------------------------------------------- |
| Surfaces | `--bg`, `--bg-elevated`, `--surface`, `--sidebar`, `--card`, `--card-2` |
| Text     | `--label`, `--label-2`, `--label-3`, `--ink`, `--on-ink`                |
| Lines    | `--line`, `--sep`                                                       |
| Accent   | `--accent`, `--accent-solid`, `--orange`, `--green`, `--red`            |
| Fills    | `--fill`, `--fill-2`, `--gray-7`, `--gray-8`, `--gray-9`, `--backdrop`  |
| Unpaid   | `--unpaid-hatch`, `--unpaid-line`, `--unpaid-border`                    |
| Money    | `--gain`, `--loss` (follow the user's red/green preference)             |
| Radii    | `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-pill`, `--r`     |
| Fonts    | `--font-sans`, `--font-mono`                                            |

Values containing `url(`, `var(`, `@import`, `expression(`, `;`, `{`, `}`, `<`, `>`, `\` or control characters are dropped, as is anything over 300 characters. Write CSS like `background: var(--card, #f9f9f9)` with a fallback. When the user switches light/dark, a theme pack or the gain/loss colors, the host pushes new values, updates `getContext().tokens` and dispatches `calends:theme` with `detail: { theme, tokens }`.

### What is blocked and why

| Blocked                                                                    | Why                                                                                                 |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `fetch()`, XHR, WebSocket, EventSource                                     | `connect-src 'none'`: ledger data must not leave the device through your page                       |
| `RTCPeerConnection` and other WebRTC APIs                                  | WebRTC can bypass `connect-src`; the boot script deletes and locks them before your code runs       |
| External `<script src>`, `<link>`, `<base>`, `<meta http-equiv>`, `<form>` | Removed before mounting; only the hashed source you shipped runs                                    |
| `<iframe>`, `<frame>`, `<object>`, `<embed>`, created at any time          | A nested frame would get a fresh window with WebRTC; creation throws and inserted nodes are removed |
| `localStorage`, `sessionStorage`, IndexedDB, cookies                       | The opaque origin has no persistent storage; use `kv` or `records`                                  |
| Remote fonts and images                                                    | Only `data:` and `blob:` URLs are allowed                                                           |

`Cmd+K`/`Ctrl+K` and `Esc` inside the page are forwarded to the host.

### Cards in the sandbox Worker

Cards run in a Web Worker inside `/api/plugins/sandbox-boot` (`sandbox="allow-scripts"`, `connect-src 'none'`). The host tries a `blob:` Worker, then a `data:` Worker, then the locked `/api/plugins/worker-host` page with a `data:` Worker. If none starts, the card fails closed with an error; plugin code never runs on a page's main thread. Inside the Worker, `fetch`, `XMLHttpRequest`, `WebSocket`, `importScripts`, `indexedDB`, `caches`, nested `Worker` and similar globals are removed.

## 5. Hard limits and security constraints

### Assets and bundles

| Limit                         | `install.sh` (systemd)                                  | Docker                               | Cloudflare with R2 (`FILES`) | Cloudflare without R2 (default) |
| ----------------------------- | ------------------------------------------------------- | ------------------------------------ | ---------------------------- | ------------------------------- |
| Asset store                   | `/var/lib/private/calends/files/plugins/blobs/<sha256>` | `/data/files/plugins/blobs/<sha256>` | R2 `plugins/blobs/<sha256>`  | D1 table `plugin_blobs`         |
| Per file                      | 512 KiB                                                 | 512 KiB                              | 512 KiB                      | 256 KiB                         |
| Per plugin (all assets)       | 2 MiB                                                   | 2 MiB                                | 2 MiB                        | 512 KiB                         |
| Assets per manifest           | 32                                                      | 32                                   | 32                           | 32                              |
| GitHub bundle download        | 3 MiB                                                   | 3 MiB                                | 3 MiB                        | 3 MiB                           |
| `calends-plugin.json` pointer | 16 KiB                                                  | 16 KiB                               | 16 KiB                       | 16 KiB                          |
| Plugins per instance          | 20                                                      | 20                                   | 20                           | 20                              |

Assets are content-addressed and verified against their SHA-256 on every read; a mismatch is never served. To work on every deployment, keep each file under 256 KiB and the whole plugin under 512 KiB.

### Records and storage

Same on all three deployments:

| Limit                              | Value                                            |
| ---------------------------------- | ------------------------------------------------ |
| One record                         | 32 KiB serialized                                |
| Per plugin                         | 2 MiB and 5,000 rows, soft-deleted rows included |
| Per instance (all plugins)         | 6 MiB and 15,000 rows                            |
| Writes per plugin                  | 5,000 per UTC day (puts, soft and hard deletes)  |
| Batch                              | 50 ops, 512 KiB request body                     |
| Single `PUT`                       | 128 KiB request body                             |
| Query page                         | default 50, max 100                              |
| Subscription references per record | 50                                               |
| String index value                 | 128 UTF-8 bytes                                  |
| KV                                 | 64 KiB per value, 1 MiB per plugin               |
| Entity data                        | 32 KiB per plugin per subscription               |
| Secrets                            | 16 per plugin, 4,096 characters each             |

The quota check only rejects a batch that makes usage larger, so shrinking records and deleting always succeed, even over quota.

### Sandbox and bridge

| Limit               | Value                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Card compute        | 500 ms per run, then the Worker is terminated; 3 failures in a row suspend the plugin for the session                                              |
| Card output         | 32 KiB `CardSpec`, depth 8, 20 rows or items, 366 trend points, 4 cards per page, 60 character titles, 160 character text; raw Worker reply 64 KiB |
| Bridge call timeout | 15 s                                                                                                                                               |
| Pending calls       | 16                                                                                                                                                 |
| Calls per second    | 20                                                                                                                                                 |
| Call payload        | 64 KiB                                                                                                                                             |
| Toast               | 1 per second, 120 characters                                                                                                                       |
| `ui.resize`         | `[320, 8000]` px                                                                                                                                   |
| `ui.navigate`       | 1 per mount, then 500 ms click shield                                                                                                              |
| Page handshake      | 10 s, then a retry button                                                                                                                          |
| Proposals           | 20 per plugin per hour, 10 minute validity, 16 KiB arguments                                                                                       |

### Public page

Visitors never run plugin JavaScript. The owner's browser computes `public.widget` cards from `maskForPublic` data only and uploads a `CardSpec` snapshot. The server re-validates it in public mode (no URLs or script schemes in any text, plugin source badge forced to the manifest name) and stores four content hashes: masked data, public page settings, manifest and the owner's date. A visitor only receives a snapshot whose hashes all still match; otherwise the card is left out.

### MCP read-only meta tools

Two host-written tools, `list_plugin_collections` and `query_plugin_records`, appear only when an enabled plugin has an `mcpReadable` collection **and** the user turned on **MCP read access** for that plugin. A fresh install, a restore and a source change all leave it off.

- `list_plugin_collections` returns `{ pluginId, collection, schemaVer, fields: [{ name, type, indexed }], indexes }` only. Titles, descriptions, defaults and the manifest description are stripped, so plugin text cannot reach the model as instructions.
- `query_plugin_records` reads live rows only, at most 50 per call, cuts strings to 2,000 characters and object keys to 64, and wraps results as `{ untrustedPluginData: true, notice, source: "plugin:<id>", records, nextCursor, truncated }`.
- Envelope size: 40 KiB for external MCP clients, 20 KiB for in-app assistant queries and 16 KiB for collection lists. Records are added whole; one that does not fit is left out with `truncated: true` and a cursor to continue.
- Unauthorized and nonexistent collections return the same error.
- External MCP tokens with `write` scope do not see these tools unless the user also turns on **Allow write tokens** for that plugin.
- Revoked plugins are never exposed. With zero plugins installed, the tool list stays exactly as before.

### Revocation, downgrades, source changes and rollback

- **Revocation**: the signed official registry and the signed community index carry `revokedIds`. A revoked plugin cannot be installed, previewed, upgraded, rolled back or re-enabled, its assets are no longer served, it cannot create proposals, sync rates, parse imports or publish public snapshots, MCP access and event delivery cannot be turned on (`403 plugin_revoked`), and its MCP tools and events stop immediately.
- **No downgrades**: upgrades must be strictly newer (`409 version_not_newer`).
- **Source changes**: the source key is `official`, `local`, `github:<owner>/<repo>` (lowercase, tag ignored) or `registry:<origin><path>`. Replacing a plugin from another source needs explicit consent (`409 source_conflict`) and then wipes host grants (`mcpReadEnabled`, `mcpAllowWriteToken`, `outboxEnabled`), saved secrets and pending events.
- **Rollback**: each version change saves the previous version's metadata in a single slot. `GET /api/plugins/:id/rollback/preview` reports risk, missing assets and newer stored `schemaVer`; `POST /api/plugins/:id/rollback` with `{ expectedCurrentVersion, acceptRiskExpansion? }` switches back atomically and empties the slot. Missing assets fail with `409 rollback_assets_missing`.

## 6. Best practices and anti-patterns

### Model domain data next to the core ledger

Complex ledgers (a shared family plan, a server fleet, member contributions) belong in your own collections. Core remains the single source of truth for subscriptions, spending, shared costs and collections.

| Do                                                                                     | Don't                                                                                  |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Store core subscription IDs in a field declared in `refs.subscriptionIdFields`         | Copy subscription names, prices or members into your records and treat them as current |
| Show `danglingRefs` as a visible warning and let the user relink                       | Silently drop or rewrite records whose subscription was deleted                        |
| Use `propose('create_subscription', ...)` when your data should become real spending   | Mirror your entries as "spending" and add them to Calends totals yourself              |
| One collection per entity (`packages`, `entries`), indexes on the fields you filter by | One giant record per user that hits 32 KiB and conflicts on every write                |
| Keep the currency on every amount and total per currency                               | Add amounts across currencies, or convert without saying which rate you used           |

See [`resource-ledger`](../examples/plugins/resource-ledger/) for this pattern end to end.

### Currencies and missing amounts

- `overview.monthly`, `pendingAmount` and `paidCount` are `null` when the host cannot compute them. Show "unknown"; never render `null` as `0` or as settled.
- Omit an amount you do not know instead of writing `0`. Count unknown entries separately in totals.
- `fx.rates` are quoted against `fx.base`. If a rate is missing, keep the original currency rather than inventing a conversion.

### Handling 409, 413 and 429

- `write_conflict` (409): reload the record, show the fresh value and let the user retry. Use `expectedVersion: 0` for creates so double-clicks cannot create duplicates.
- `quota_exceeded` (413): tell the user and offer cleanup. Soft deletes do not free quota; hard deletes do.
- `rate_limited` (429): the daily budget resets at 00:00 UTC. Batch related writes instead of writing on every keystroke.
- Bridge `rate limited` or `too many pending calls`: debounce and await calls instead of firing them in loops.
- Toasts are limited to 1 per second; keep an inline status line as the primary feedback.

### Local iteration with `allowReinstall`

Reinstalling the same or a lower version is allowed only when both the installed copy and the new bundle are local files. **Install from file** shows the update sheet and sends `allowReinstall: true` after you confirm; `POST /api/plugins/install` accepts the same flag. Your records, KV, entity data, settings and secrets are kept. Bump the version before you publish: installs from GitHub, the registry and the official catalog never allow reinstalling.

Use a separate test instance with fictional data while developing. Never point an experimental plugin at a real ledger.

### Pages

- Measure your content element for `ui.resize`, not `document.body` with `min-height: 100vh`: the iframe grows, the viewport grows and the height never settles.
- Build DOM with `textContent`; even inside the sandbox, do not turn record data into markup.
- Re-render on `calends:theme` if you computed anything from token values.

## 7. Packaging, GitHub publishing and discovery

### Bundle format

```json
{ "manifest": { "...": "...", "assets": { "page.html": "<sha256 hex>" } }, "assets": { "page.html": "<exact file content>" } }
```

Every key in `assets` must be declared in `manifest.assets` with the SHA-256 of its exact UTF-8 content, and every declared asset must be present. A bundle may not contain `secrets`, preset webhook fields or the reserved host keys. Text assets only: `js`, `css`, `html`, `json`, `svg`.

### Generating `bundle.json`

```js
// build.mjs: node build.mjs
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

The reference plugin ships the same script as [`build.mjs`](../examples/plugins/resource-ledger/build.mjs). Validate before publishing: `validatePluginManifest` from `shared/plugin-contract.ts` in a Calends checkout, or install it on a test instance.

### `calends-plugin.json` pointer (optional)

By default the host reads `bundle.json` from the repository root at the tag. To keep it elsewhere, add `calends-plugin.json` at the root:

```json
{ "bundle": "dist/bundle.json" }
```

The path must be relative, end in `.json`, have at most 4 segments and contain no `%`, `..` or `\`. The pointer is limited to 16 KiB and the bundle to 3 MiB.

### Publishing on GitHub

1. Set `manifest.version`, for example `1.2.3`, and rebuild `bundle.json`.
2. Commit and push a tag that matches it exactly: `v1.2.3` or `1.2.3`. The host checks `tag without the leading v === manifest.version` (`422 tag_version_mismatch`).
3. Users install `github:owner/repo@v1.2.3` (or `owner/repo@v1.2.3`) in **Settings → Plugins → Install from GitHub**.

Rules: a bare `owner/repo`, branches such as `@main`, `@master`, `@latest`, `@dev`, and commit SHAs are rejected with `400 pin_required`. The host only downloads from `raw.githubusercontent.com` at `refs/tags/<tag>`, sends `User-Agent: Calends-Plugin-Platform/1.0`, follows no redirects (a renamed or transferred repository stops resolving instead of silently pointing somewhere else) and never calls `api.github.com` for installs. The preview returns the tag and bundle SHA-256, and the install must match both (`409 bundle_changed`), so a re-tagged release cannot slip in between preview and install. Never move a published tag; publish a new version instead.

Update checks run at most once every 20 hours, never upgrade automatically and only show a badge. Plugins installed straight from GitHub that are not in the community index are checked through Git smart HTTP, at most 5 repositories per day.

### Community discovery

Add the `calends-plugin` topic to your repository. Calends shows community plugins from a signed `community-index.json` built by CI (archived repositories and forks are filtered out, the latest tag is resolved, `revokedIds` is included). A live GitHub search fallback is used only when no signed index is configured, and then only with `GITHUB_TOKEN` or on a Node deployment (`install.sh` or Docker) when someone opens the marketplace: never from scheduled jobs, with a refresh lock, a 1 hour cache and `ETag`. The search box filters cached results locally instead of sending your query to GitHub. Community entries always carry an "unreviewed" badge and are listed separately from official plugins, whatever the repository says about itself.

### Official curated registry checklist

The curated registry lives in the separate `calends-plugins` repository and is signed with Ed25519. Each entry is `{ bundleUrl, bundleSha256, manifest }`; the host skips any entry it cannot validate instead of rejecting the whole registry, caches it for 30 minutes and accepts at most 200 entries and 500 revoked IDs. Before you submit a pull request there:

- [ ] `validatePluginManifest` passes with no issues, and every asset hash matches.
- [ ] The ID is yours (reverse domain) and does not use a reserved ID or prefix.
- [ ] The tag equals `manifest.version` and will never move.
- [ ] Each asset is under 256 KiB and the plugin under 512 KiB, so it installs on Cloudflare without R2.
- [ ] Capabilities are minimal: every data scope, write scope and egress host is used and explained in the README.
- [ ] No remote code, no obfuscated or minified-only sources, no tracking.
- [ ] Missing amounts are shown as unknown, never as zero; core financial totals are not reimplemented.
- [ ] `mcpReadable` collections contain no free text that reads like instructions to an AI.
- [ ] Works in light and dark, with theme packs and on a 390 px wide screen.
- [ ] Tested on a separate instance with fictional data only.
- [ ] The README lists what is stored, which scopes are needed and how to remove the data (uninstalling deletes all plugin storage).

## See also

- [`@calends/plugin-sdk`](../packages/plugin-sdk/README.md): TypeScript types and helpers for everything above.
- [`examples/plugins/`](../examples/plugins/): one example per tier, the official `carpool-bundle` and `carpool-calendar` view plugins, plus the `resource-ledger` reference.
- [Architecture](../ARCHITECTURE.md) and [self-hosting guide](self-hosting.md).
