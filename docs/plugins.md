# Building Calends plugins

[← README](../README.md) | [简体中文](plugins.zh-CN.md) | [`@calends/plugin-sdk`](../packages/plugin-sdk/README.md)

This handbook covers plugin API `^1.0`. Every number below comes from the host source: the contract in [`shared/plugin-contract.ts`](../shared/plugin-contract.ts), the data projections in [`shared/plugin-mask.ts`](../shared/plugin-mask.ts), the interface nodes in [`shared/plugin-ui.ts`](../shared/plugin-ui.ts), the Worker side in [`worker/plugins/`](../worker/plugins/) and the host side in [`app/src/plugins/`](../app/src/plugins/). When this guide and the code disagree, the code wins; please open an issue.

Plugins never change the core ledger directly. They read masked projections, keep their own data in plugin storage, and can only propose ledger changes that the user confirms one by one in a host sheet. The same rules apply on all three deployments: `install.sh` (systemd), Docker and Cloudflare Workers.

## 1. Quick start and choosing a tier

| You want to                                                                                                     | Tier | Runs where                                                      | Extension points                                                                                            |
| --------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Recolor the app, translate it, add service presets or send reminders to a chat app                              | 1    | Host only, no plugin code                                       | `themes`, `locales`, `catalogs`, `webhooks`                                                                 |
| Compute a card, add an editor section, ship pages and detail blocks with your own data, or propose ledger edits | 2    | Sandboxed Worker, `connect-src 'none'`                          | `cards`, `editorSections`, `surfaces`, `actions`, `collections`, proposals                                  |
| Provide exchange rates, a notification channel, a backup target, an importer or an event feed                   | 3    | Your HTTPS server, called by the host with HMAC-signed requests | `remote.fxProvider`, `remote.notifyChannel`, `remote.backupStore`, `remote.importerParser`, `remote.outbox` |

Pick the lowest tier that works. Tier 1 cannot read data, write anything or run code. Tier 2 reads only what its `capabilities.data` grants and cannot reach the network. Tier 3 talks to your server and every endpoint host must be listed in `capabilities.egress`.

For `remote.outbox`, [replay a lost reply](../examples/plugins/outbox-report/README.md) and check that a second delivery queues no extra report.

### Five minute starter (a Tier 2 page)

A page is a **surface**: `main.js` describes it with host nodes and Calends draws it with its own components. Plugin code has no DOM, HTML or CSS.

1. Create a folder with `main.js`:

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

2. Add `strings/en.json`:

   ```json
   { "title": "Hello", "empty": "No subscriptions yet" }
   ```

3. Next to them, write `bundle.json` with empty hashes:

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

4. Fill in hashes and embed the files with the [packaging script](#generating-bundlejson), then open **Settings, Plugins, Install from file** and pick `bundle.json`. Review the permission card and install. The page shows up under **Plugins** in the sidebar.
5. Edit, run the script again and reinstall the same version: for local files the install sheet offers a reinstall after you confirm (see [local iteration](#local-iteration-with-allowreinstall)).

[`examples/plugins/component-gallery`](../examples/plugins/component-gallery/) draws every node. [`resource-ledger`](../examples/plugins/resource-ledger/) is the full reference with collections, forms, batches and proposals.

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
| `main`         | The script for cards and surfaces: a `.js` path listed in `assets`. Required with `surfaces` or `cards`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `assets`       | Up to 32 entries, path to lowercase SHA-256 hex. Paths: up to 4 segments, no `..`, `%`, `\` or leading `/`. Types: `js`, `css`, `html`, `json`, `svg`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `strings`      | Optional locale to `.json` asset, see [languages](#languages)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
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

| Key              | Max    | Notes                                                                                                                                                                                                                                               |
| ---------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `themes`         | 8      | Colors only, from 33 semantic tokens. Contrast is checked (body text 4.5, accent 3.0) against the default theme                                                                                                                                     |
| `locales`        | 40     | Up to 5,000 messages, 2,000 characters each, no `<` or `>`. Security, permission and review keys (`plugins.`, `oauth.`, `connect.`, `security.` and others) cannot be overridden; confirm dialogs and the plugin settings page always use host text |
| `catalogs`       | 4      | Up to 500 services each                                                                                                                                                                                                                             |
| `webhooks`       | 4      | `POST` or `PUT`, up to 8 fields, 16 headers, 8,192 character body. Placeholders: `{{digest.*}}`, `{{config.<field>}}`, `{{secret.<field>}}`                                                                                                         |
| `cards`          | 8      | Slots `overview`, `report`, `public.widget`                                                                                                                                                                                                         |
| `editorSections` | 4      | A schema rendered inside the subscription editor, stored as the plugin's entity data; sections you stop declaring keep their data but are no longer shown                                                                                           |
| `surfaces`       | 12     | See [surfaces and actions](#surfaces-and-actions)                                                                                                                                                                                                   |
| `actions`        | 8      | `{ id, on, title, icon?, opens }`                                                                                                                                                                                                                   |
| `collections`    | 8      | See [collections](#collections-declaration)                                                                                                                                                                                                         |
| `tools`          | 8      | See [tools for AI clients](#tools-for-ai-clients)                                                                                                                                                                                                   |
| `remote`         | 1 each | Tier 3 endpoints                                                                                                                                                                                                                                    |

Contribution IDs (cards, sections, surfaces, actions) match `^[a-z][a-z0-9-]{0,31}$`. An instance holds at most 20 plugins.

### Tools for AI clients

`contributes.tools` lets MCP clients and the built-in assistant do what your interface does. Plugin code never runs on the server, so a tool is data: the host runs its steps, previews them and saves the ledger and your records together. Tier 2 or 3 with the `app` context, at most 8 tools of 16 KiB each.

| Field         | Notes                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Same pattern as other contribution IDs                                                                                                                     |
| `title`       | Shown on the confirmation card, translatable                                                                                                               |
| `description` | One line, up to 280 characters. It is all an AI client sees before it asks for the schema, so say what the tool does and what it leaves alone              |
| `input`       | Object schema with `additionalProperties: false` and identifier property names                                                                             |
| `steps`       | 1 to 16 steps, run in order. At least one must be `put`, `join` or `ledger`                                                                                |
| `summary`     | Up to 12 rows for the card: `{ label, value or text, currency?, months?, when? }`. Ledger changes are always listed by the host, whatever the summary says |

| Step (`use`)    | What it does                                                                            | Arguments                                                                        | Result                                    |
| --------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| `find`          | One of your records, by ID or by a unique name                                          | `collection`, `ref`, `by`, `where?`                                              | `id`, `data`                              |
| `absent`        | Stops when a matching record exists                                                     | `collection`, `same: [{ field, value }]`, `where?`, `not?`                       |                                           |
| `put`           | Creates a record, or merges into `id`. `null` removes a field                           | `collection`, `data`, `id?`                                                      | `id`, `data`                              |
| `subscriptions` | Resolves names or IDs                                                                   | `refs?`, `within?`, `shareable?`, `min?`                                         | `ids`, `names`, `items`                   |
| `person`        | A roster person, or a new name                                                          | `ref`                                                                            | `id`, `name`, `key`                       |
| `currency`      | Checks a currency code                                                                  | `value`                                                                          | `code`                                    |
| `split`         | Splits an amount in minor units, by monthly cost, by `weights`, or as given in `manual` | `total`, `currency`, `over`, `weights?`, `manual?`                               | `total`, `parts`, `manual`                |
| `sum`           | Adds up split parts                                                                     | `of`, `currency`, `only?`                                                        | `total`                                   |
| `join`          | Adds a person to the shared plan of each subscription, starting one where needed        | `subscriptions`, `person`, `amounts`, `currency`, `billEvery`, `seats`, `total?` | `links`, `person`, `parts`, `total`       |
| `ledger`        | One of the six proposal actions                                                         | `action`, `args`                                                                 | `subscriptionId`, `memberId`, `receiptId` |

Name a result with `as` and refer to it later. There are four expressions and no arithmetic:

- `{ "$": "bundle.data.seats", "or": 2 }` reads `input`, `today`, `base` (base currency) or an earlier result.
- `{ "$if": <expr>, "is": <expr>, "then": <expr>, "else": <expr> }`. Without `is` it tests for a value.
- `{ "$each": <list>, "value": <expr> }`, with `item` inside. It cannot be nested, and a list over 50 items stops the run.
- `{ "$id": "s" }` makes an ID with that prefix.

In `split`, `sum` and `join`, amounts must fit the currency's smallest unit, and a manual split needs one amount per subscription. `join` never changes what someone already on a subscription pays: `links`, `parts` and `total` report the real amounts, and it stops if their currency or billing period differs. Pass the price the user gave as `total` and it also stops when the real total is not that price.

Each step needs the capability it uses: `plugin:records` for your records, `proposal:write` for `join` and `ledger`, and the matching data scopes. A tool whose capabilities were not granted is not offered. Declaring tools adds the risk reason `mcp-tools`; a new tool, or a ledger action an existing tool did not use before, asks the user to approve again on upgrade. [`carpool-bundle`](../examples/plugins/carpool-bundle/bundle.json) declares three.

### Icons: card logo vs navigation icon

Calends separates **colorful card logos** from **monochrome navigation icons** so marketplace cards stay recognizable while the sidebar stays calm and consistent:

| Surface                                  | Manifest field                | Allowed values                                                                                                                                                     | Guidelines                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin Marketplace and Installed cards   | `manifest.icon`               | A bundled `.svg` asset (listed in `assets`, ≤ 16 KiB) or a built-in name from `PLUGIN_ICONS`                                                                       | Prefer a square colorful rounded SVG (`viewBox="0 0 64 64"`, e.g. a 52×52 rounded square with `rx="14"`) for strong identity. Isolated `<img>` SVGs do not inherit CSS `currentColor`, so pick colors that work on both light and dark surfaces. Remote image URLs, `<script>`, `<foreignObject>`, inline event handlers and star/sparkle marks are rejected. |
| Sidebar, mobile "More", actions and `⌘K` | `icon` on a surface or action | Strictly the host monochrome line icons (`chart`, `cal`, `list`, `wallet`, `coins`, `receipt`, `file`, `folder`, `bell`, `leaf`, `globe`, `link`, `users`, `swap`) | Never ship colorful graphics for navigation. Users can hide any plugin page under **Settings, Sidebar** and still open it from the Installed card or `⌘K`.                                                                                                                                                                                                    |

### Stable and experimental extension points

| Stable across all `1.x` hosts                  | Experimental (may change in a minor host release)                                                                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`, `locale`, `catalog`, `notify.webhook` | `card.overview`, `card.report`, `public.widget`, `editor.section`, `nav.page`, `row.action`, `palette.command`, `proposal`, `fx.provider`, `notify.channel`, `backup.store`, `importer.parser`, `outbox`, `tool` |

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
- Bump `schemaVer` when the meaning of stored data changes. Old rows keep their old `schemaVer`; read them defensively and migrate in your plugin if you need to. Backups restore even when stored rows are older or newer than the declared schema.
- **Indexes are immutable.** For an existing collection ID, the index field names and their encoding family (`s` for string and date, `n` for number and integer, `b` for boolean) can never change: `400 collection_indexes_immutable` on install, `409` on rollback. To index differently, create a new collection ID and copy the rows.
- Removing a collection and adding it back later with indexes is rejected while rows from the earlier declaration still exist (including soft-deleted ones), because those rows were encoded under the earlier declaration. Hard-delete the leftover rows first, or pick a new ID.

### Reserved host keys

`outboxEnabled`, `mcpReadEnabled`, `mcpAllowWriteToken` and `mcpToolsEnabled` belong to the host. A bundle may not preset them (`host_preset_forbidden`), a `config` schema may not declare them (`reserved-key`), the generic config API ignores them and plugin code never sees them. They change only through their own settings switches, and are reset to off on restore and on a source change.

## 3. Storage and data access

### Picking a store

| Store       | Scope            | Shape                                                             | Limits                                  | Use it for                                       |
| ----------- | ---------------- | ----------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------ |
| Key-value   | `plugin:kv`      | Key to JSON value; keys `^[A-Za-z0-9_.:-]{1,128}$`, not only dots | 64 KiB per value, 1 MiB per plugin      | Settings, cursors, small caches                  |
| Entity data | `plugin:entity`  | One JSON object per plugin per core subscription                  | 32 KiB per object                       | Extra fields shown in an `editor.section`        |
| Records     | `plugin:records` | Typed collections with schema, 3 indexes, CAS and batches         | See [hard limits](#records-and-storage) | Domain data: packages, servers, members, entries |

None of these writes advance the core ledger revision. Plugin data has its own revision.

### Record shape and API

A record as returned by the host:

```json
{ "id": "demo-pkg-1", "version": 3, "schemaVer": 1, "data": { "name": "Family plan" }, "createdAt": "...", "updatedAt": "...", "danglingRefs": [] }
```

| Route                                                                           | Plugin call                                                           | Notes                                                                   |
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

Query parameters (pass them as the `filter` object):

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

| Status | Code                  | Server message                            | Meaning                                  |
| ------ | --------------------- | ----------------------------------------- | ---------------------------------------- |
| 409    | `write_conflict`      | `record changed elsewhere`                | A CAS check failed                       |
| 413    | `quota_exceeded`      | `plugin record quota exceeded`            | Per-plugin or instance quota             |
| 413    | `record_too_large`    | `record too large`                        | A single record over 32 KiB              |
| 429    | `rate_limited`        | `daily record write budget exceeded`      | 5,000 writes for this plugin today (UTC) |
| 400    | `invalid_record`      | `record does not match collection schema` | Schema validation failed                 |
| 400    | `too_many_operations` | `at most 50 operations`                   | Batch too long                           |

HTTP clients get `{ error, code }`. Inside a plugin the call rejects with an `Error` carrying a `code` (the one in the table, or a host code such as `forbidden` or `not_found`); match on `code`, not on text.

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

`cron` covers scheduled work and event delivery. In the `public` context only `public:projected` ever applies. A Tier 2 or 3 plugin that reads any data is flagged high risk (`executable-data-read`); proposals, remote hooks, reading people or collections, reading data while declaring egress, fixed webhook targets and MCP-readable collections each add their own reason. Adding a scope, a context, an egress host, a risk reason or a newly MCP-readable collection in an upgrade forces the user to approve again (`risk_expansion`).

## 4. Surfaces and native UI

Plugin interface is data. `main.js` returns a tree of nodes, the host validates it against [`shared/plugin-ui.ts`](../shared/plugin-ui.ts) (the only list of nodes and properties) and draws it with the same React components as the rest of the app. Theme, dark mode, type and spacing come with it.

### Surfaces and actions

`contributes.surfaces` declares where the interface appears:

| `slot`                 | Where                                      | `params`         | Extra fields                |
| ---------------------- | ------------------------------------------ | ---------------- | --------------------------- |
| `nav.page`             | A page in the sidebar and under "More"     | none             | `icon`                      |
| `family.mode`          | An extra mode on the shared plans page     | none             |                             |
| `family.view`          | An extra view next to the grid and list    | none             |                             |
| `subscription.section` | A block at the end of subscription details | `subscriptionId` | `when: { refs }`            |
| `person.section`       | A block at the end of person details       | `personId`       | `when: { refs }`            |
| `sheet`                | A sheet your plugin or an action opens     | what you pass    | `size`: `narrow` / `detail` |

A plugin declares at most 12 surfaces. `when.refs` names one of your collections that declares `refs.subscriptionIdFields` or `refs.personIdFields`: the Worker then starts only for objects that collection references. A detail page shows at most one block per plugin and four blocks in total, loaded as they scroll near. At most two plugin sheets stack.

`contributes.actions` (at most 8) is `{ id, on, title, icon?, opens }`: `on` is `subscription` or `palette`, `opens` names one of your `nav.page` or `sheet` surfaces. `subscription` needs `subscriptions:summary` and is hidden in read-only mode.

Surfaces and in-app cards need `capabilities.contexts` to include `app`, and `main` must be a `.js` asset. Visitors of the public page never run them.

### A surface definition

```js
calends.surface('main', {
  load: async ({ params, today }) => ({ rows: (await calends.records.query('entries', {})).records }),
  init: ({ data }) => ({ picked: null }),
  render: ({ data, state, form, ctx, t }) => ui.Page({ title: t('title') }, []),
});
```

- `load` may be async and reads data. It runs again when the ledger, your plugin data, the day or the language changes.
- `init` runs once and returns the first `state`.
- `render` must be synchronous and return a node or `null` (a section that returns `null` takes no space).
- `ctx` has `params`, `today`, `locale`, `compact`, `readonly`, `slot` and `surfaceId`.

`calends.getData()`, `calends.records.get/query` and `calends.kv.get` are the only calls outside an event handler.

### Nodes

| Group    | Nodes                                                                                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Layout   | `Page`, `Sheet`, `Panel`, `Group`, `Cell`, `Stack`, `Row`, `Grid`, `Tabs`, `Seg`                                                                                                                  |
| Display  | `Text`, `Badge`, `Hint`, `Money`, `Date`, `Metrics`, `Notice`, `Empty`, `Table`, `EntityCard`, `Timeline`, `MonthGrid`                                                                            |
| Entities | `SubIcon`, `SubIcons`, `SubName`, `SubLink`, `PersonName`, `PersonAvatar`, `PersonAvatars`                                                                                                        |
| Actions  | `Button`, `IconButton`, `ConfirmButton`, `Menu`                                                                                                                                                   |
| Forms    | `Form`, `MoneyField`, `DateField`, `TextField`, `NoteField`, `NumberField`, `CurrencyField`, `SelectField`, `ToggleField`, `StepperField`, `ChipsField`, `SubPicker`, `PersonPicker`, `CheckList` |

The exact properties are typed as `UIProps` in the SDK. Things worth knowing:

- Nodes with `onPress`, and list rows and items, need a stable `key`; without one that row is dropped.
- `Money` takes `value` with `currency`, or `parts` that the host converts to the ledger currency. `value: null` draws a dash and is never `0`.
- Entity nodes take IDs and draw only what your granted data scopes include. Anything else, including proxy subscriptions, is a neutral placeholder.
- A label can be `{ template, vars }`, where `vars` are `Money`, `Date`, `SubName` or `PersonName` nodes, so translations keep their own word order. Use each variable at most twice.
- `Timeline` rows take `segments`, or only `subscriptionId` to let the host draw charges (needs `subscriptions:charges`, three years each way). `window` spans at most 3,660 days, within the years 1900 to 2199.

### Forms

`form(id, initial)` in `render` declares a form and returns its current `values`. `ui.Form({ id, onSubmit, onChange, errors }, fields)` draws it. The host owns the drafts: typing is never overwritten, and IME composition is not interrupted.

- `onChange` receives `{ name, values }`, 120 ms after typing in text and number fields and at once for other controls.
- `onSubmit` receives only the fields currently drawn. An empty field is absent, never `0`. A draft that is not a number blocks the submit.
- Return `errors` (`{ field: message }`, `{ field: { item: message } }`, `_` for the whole form) to show them; a changed field drops its error.
- `api.form(id).set(values)` changes values and `markSaved()` marks them as stored. Changing the `key` of a `Form` resets it.
- What the user submits is what they saw: if an automatic amount (a `MoneyField` `placeholder`) changes between seeing it and pressing, the submit is cancelled and they press again. This check does not cover amounts written into `Text`.

### Events and permission to act

Handlers are functions of `(payload, api)`. `api` has:

| Call                                                                        | Needs                                               |
| --------------------------------------------------------------------------- | --------------------------------------------------- |
| `setState(patch)`, `form(id)`                                               | nothing                                             |
| `records.put/delete/batch`, `kv.set/delete`                                 | `plugin:records`, `plugin:kv`                       |
| `open(sheetId, params)`, `close(value)`                                     | a real click                                        |
| `propose(action, args)`, `proposeBatch(steps)`                              | `proposal:write` and a real click                   |
| `openCore('subscription' \| 'member', ids)`, `navigate({ subscriptionId })` | the matching data scope, a real click               |
| `attachReceiptFiles(targets)`                                               | `proposal:write`, `share:collections`, a real click |

One real click grants one permit that lasts 15 s and is spent by the first such call. Timers, `load` and debounced form changes have no permit. Within one handler you get another permit only after a confirmed proposal, an `open` sheet that closed normally, or at least one attached receipt; after any other outcome only `close` works.

`propose` resolves with `{ status: 'confirmed', results, synced }`, `{ status: 'cancelled' }` or `{ status: 'unknown', proposalId }`. On `unknown` the forms lock: never submit the same write again on your own. `open` resolves when the sheet closes.

`propose` takes `create_subscription`, `update_subscription`, `record_payment`, `record_receivable`, `set_share` and `save_share_member` only (no deletes), 1 to 8 steps written together or not at all. Proxy subscriptions are invisible to it. The confirm card shows the host's own diff, never your text, and its button ignores the first 500 ms. `set_share` may only set role `owner` on a plan you do not merely join, with `rule_from` not in the past and `seats` not below the members aboard plus the owner; updating a member accepts only `fee`, `fee_currency`, `bill_every`, `follow_rule` and a `fee_from` not in the past. A new member may not carry `left`, `leave_refund` or `fee_from`, and needs `fee` whenever `bill_every` or `fee_currency` is given; `bundle.parent` takes a subscription ID only; `record_payment` may not carry `replace` or `allow_duplicate`; a proposal that changes nothing is rejected. `record_receivable` records shared plan receipts only, and `update_subscription` may not set `shift_billing`. `url` and `manage_url` take http(s) addresses only.

### Languages

`manifest.strings` maps a locale to a `.json` asset of `{ key: text }`. The host picks the app language, then its base language, then `en`, then the first one; `t(key, { name })` fills `{name}`. `t` has no plural rules, so word counts so they read well for any number. Surface and action titles are `{ default, "<locale>": ... }`, up to 40 characters and 20 locales. `manifest.name` and `description` are plain strings and are not localized. Calends ships `de`, `en`, `es`, `fr`, `id`, `ja`, `ko`, `pt-BR`, `ru`, `tr`, `vi`, `zh-CN`, `zh-HK` and `zh-TW`.

### When something fails

A thrown `load`, `render` or handler shows the host's retry or error state and writes one record to the browser console:

```text
[calends plugin dev.example.hello] surface main load-failed: TypeError: data.map is not a function
  at main.js:3:18
```

A rejected tree is logged with the plugin ID, surface ID and the path of the problem. Three crashes in a row suspend the plugin until reload.

## 5. Interface conventions

### Advice

Nothing here blocks an install. It keeps a plugin looking like part of Calends; the Basics tab of [`component-gallery`](../examples/plugins/component-gallery/) shows the tones, sizes, spacing and radii the host draws with.

| Topic                 | Do                                                                                                             | Avoid                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Fine print            | `Cell({ label: 'Backup' }, [toggle])`, with `sub` only for live state such as the last backup time             | A `sub` or `Group.foot` that explains what the switch or the rule does |
| Repeated figures      | Show a total once on a page, with one name and one sign                                                        | The same total in `Metrics` and again in a panel title                 |
| Amounts               | `ui.Money({ value, currency })`, `value: null` when unknown                                                    | `ui.Text({ text: '$' + (x \|\| 0) })`                                  |
| Names                 | `ui.SubName({ id })`, `ui.PersonName({ id })`                                                                  | Copying names into your records and printing them                      |
| Tones                 | `loss` for overdue, `warn` for waiting on someone, `gain` for income (red and green follow the user's setting) | A tone used as decoration                                              |
| Buttons               | One `primary` action per view, `ConfirmButton` for deleting                                                    | Several primary buttons, delete on a plain `Button`                    |
| Choices               | `Seg` for two to four short labels, `SelectField` for more                                                     | A `Seg` with sentences in it                                           |
| Badges                | A word or a number                                                                                             | A sentence inside a `Badge`                                            |
| Nothing to show       | `ui.Empty({ title })`, or `null` for a section                                                                 | A `Notice` describing how the feature works                            |
| Icons and punctuation | The host icons                                                                                                 | Stars, sparkles or emoji as decoration                                 |

### Rules the host enforces

- Nodes carry meaning only: there is no style, class, color, pixel, HTML or URL property, and unknown properties are dropped.
- An unknown node, a wrong type or a tree over the limits rejects the whole tree.
- The ledger changes only through a proposal the user confirms; opening, proposing and navigating need a real click.
- Entity nodes draw only what the granted data scopes include.
- An unknown amount or date is `null` and draws a dash.

## 6. Hard limits and security constraints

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

### Sandbox, sessions and interface

| Limit        | Value                                                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Card compute | 500 ms per run, then the Worker is terminated; 3 failures in a row suspend the plugin for the session                                              |
| Card output  | 32 KiB `CardSpec`, depth 8, 20 rows or items, 366 trend points, 4 cards per page, 60 character titles, 160 character text; raw Worker reply 64 KiB |
| Node tree    | 256 KiB, 4,000 nodes, depth 16, 500 characters per text, 1,000 entries per list, 16 forms, 10 trees per second                                     |
| Sessions     | One Worker per plugin, 4 at once; hidden ones are reclaimed first                                                                                  |
| Watchdog     | A handler must return control within 2 s; 3 crashes in a row suspend the plugin                                                                    |
| Calls        | 15 s timeout, 16 pending and 20 per second per surface, 64 KiB arguments                                                                           |
| Click permit | 15 s, spent once                                                                                                                                   |
| Proposals    | 20 per plugin per hour, 10 minute validity, 32 KiB request body                                                                                    |

Plugin code runs in a Web Worker inside a locked page (`sandbox="allow-scripts"`, opaque origin, `connect-src 'none'`). `fetch`, `XMLHttpRequest`, `WebSocket`, `importScripts`, `indexedDB`, `caches`, nested `Worker` and similar globals are removed. If no Worker can start, the plugin fails closed; its code never runs on the page's main thread.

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

### MCP plugin tools

However many plugins are installed, AI clients get at most three extra tools, and details are read only when needed: `list_plugin_tools` (IDs and one line each), `describe_plugin_tool` (one input schema) and `run_plugin_tool`. They appear only when an enabled plugin declares [tools](#tools-for-ai-clients) **and** the user turned on **Let AI run plugin actions** for it. It is off after an install, a restore and a source change, and independent of read access. While they are available, the client is also told that a name the core tools cannot find may be a plugin record, so choose names and descriptions a user would say.

- Only `write` tokens and the built-in assistant see them. The assistant still asks for confirmation on a card before each save.
- `run_plugin_tool` with `dry_run: true` returns the ledger differences, the records and a `plan`. It also lists members who keep their current price. Saving needs that `plan`; the host runs the steps again and refuses if anything differs from the preview.
- Ledger changes, records and the used plan are saved in one batch or not at all. Sending the same plan again returns the first result with `already_saved: true`.
- A plan stops working when the plugin is updated, switched off, reinstalled or its permissions change. It lasts 24 hours. A plugin gets 120 previews an hour, and one run changes at most 32 ledger items.
- `get_settings` adds `plugins` (ID, version, whether it is on, `ai_read`, `ai_tools`) when any are installed, so a client can tell the user what to switch on. Installing and granting access stay in the app.

### Revocation, downgrades, source changes and rollback

- **Revocation**: the signed official registry and the signed community index carry `revokedIds`. A revoked plugin cannot be installed, previewed, upgraded, rolled back or re-enabled, its assets are no longer served, it cannot create proposals, sync rates, parse imports or publish public snapshots, MCP access and event delivery cannot be turned on (`403 plugin_revoked`), and its MCP tools, events, notification channels, remote backups, public cards and public theme stop immediately.
- **Older hosts**: self-hosted Calends often lags behind plugins. When you use something added after `1.0`, raise `api` (for example `^1.1`): an older host then answers `409 host_outdated` and asks the user to update Calends. A signed registry may list several versions of one plugin, newest first; each host takes the first one it supports.
- **No downgrades**: upgrades must be strictly newer (`409 version_not_newer`).
- **Source changes**: the source key is `official`, `local`, `github:<owner>/<repo>` (lowercase, tag ignored) or `registry:<origin><path>`. Replacing a plugin from another source needs explicit consent (`409 source_conflict`) and then wipes host grants (`mcpReadEnabled`, `mcpAllowWriteToken`, `mcpToolsEnabled`, `outboxEnabled`), saved secrets and pending events.
- **Rollback**: each version change saves the previous version's metadata in a single slot. `GET /api/plugins/:id/rollback/preview` reports risk, missing assets and newer stored `schemaVer`; `POST /api/plugins/:id/rollback` with `{ expectedCurrentVersion, acceptRiskExpansion? }` switches back atomically and empties the slot. Missing assets fail with `409 rollback_assets_missing`.

## 7. Best practices and anti-patterns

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
- Calls rejected for rate or pending limits: debounce and await calls instead of firing them in loops.

### Local iteration with `allowReinstall`

Reinstalling the same or a lower version is allowed only when both the installed copy and the new bundle are local files. **Install from file** shows the update sheet and sends `allowReinstall: true` after you confirm; `POST /api/plugins/install` accepts the same flag. Your records, KV, entity data, settings and secrets are kept. Bump the version before you publish: installs from GitHub, the registry and the official catalog never allow reinstalling.

Use a separate test instance with fictional data while developing. Never point an experimental plugin at a real ledger.

## 8. Packaging, GitHub publishing and discovery

### Bundle format

```json
{ "manifest": { "...": "...", "assets": { "main.js": "<sha256 hex>" } }, "assets": { "main.js": "<exact file content>" } }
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
