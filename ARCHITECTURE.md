# Architecture

[README (EN)](README.en.md) | [中文](README.md) | [Contributing](CONTRIBUTING.md) | [Code standards](docs/code-standards.md) | [Self-hosting](docs/self-hosting.md)

Calends is a single-owner subscription ledger built around one TypeScript domain layer and one Worker backend. React renders the interface, `shared/` holds the accounting and domain rules shared by browser and server, and D1 provides the persistence API. Docker and systemd installs run the same Worker bundle on Node with `node:sqlite`, rather than maintaining a second server implementation.

This document explains how the subsystems fit together and why key design choices exist, so contributors and self-hosters can reason about the system without reading every file.

## Runtime map

```mermaid
flowchart LR
    Public[Public page /public] --> PublicAPI[GET /api/public]
    App[Calends app /] --> API[Authenticated /api/*]
    Client[MCP client] --> MCP[Bearer-authenticated /mcp]
    API --> Store[worker/store.ts]
    PublicAPI --> Store
    Store --> DB[(D1 or local SQLite)]
    PublicAPI --> Mask[shared/mask.ts]
    Mask --> Public
    MCP --> Tools[worker/ai/mcp-tools.ts]
    Assistant[In-app assistant] --> Tools
    Tools --> Store
    API --> Domain[shared billing and phases]
    Tools --> Domain
    App --> Domain
    Public --> Domain
    Cron[Scheduled handler] --> Notify[Reminders and FX refresh]
    Notify --> Store
    Notify --> Domain
```

Arrows show calls or response flow, not separate services. The public API verifies that sharing is enabled before returning masked state. Browser sessions, MCP tokens and mobile sync tokens are independent authentication mechanisms. A configured `BASE_PATH` prefixes all routes; examples below assume a root deployment.

## Subsystems and source of truth

| Subsystem                         | Start here                                                                                                                                                                                                                           | Responsibilities                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| App entry and navigation          | [app/src/main.tsx](app/src/main.tsx), [app/src/app.tsx](app/src/app.tsx), [app/src/modules.tsx](app/src/modules.tsx), [app/src/router.ts](app/src/router.ts)                                                                         | Choose the app or public bundle, register core and plugin pages, drive navigation and routes.     |
| Browser state and persistence     | [app/src/store.ts](app/src/store.ts), [worker/index.ts](worker/index.ts), [worker/store.ts](worker/store.ts)                                                                                                                         | Optimistic updates, revision polling, API routing and transactional database writes.              |
| Billing and subscription history  | [shared/types.ts](shared/types.ts), [shared/billing.ts](shared/billing.ts), [shared/phases.ts](shared/phases.ts), [shared/bundle.ts](shared/bundle.ts)                                                                               | Dated plan phases, payment modes, trials, price history, bundled perks and renewals.              |
| Financial views and reports       | [shared/metrics.ts](shared/metrics.ts), [shared/scope-report.ts](shared/scope-report.ts), [shared/fx.ts](shared/fx.ts), [shared/fx-total.ts](shared/fx-total.ts)                                                                     | Currency conversion, missing-FX propagation, scope/month reports, year outlook and review.        |
| Sharing and access                | [shared/mask.ts](shared/mask.ts), [worker/auth.ts](worker/auth.ts), [worker/oauth.ts](worker/oauth.ts), [worker/ics.ts](worker/ics.ts)                                                                                               | Public allow-listing, passwords, passkeys, sessions, OAuth 2.1 and private ICS feeds.             |
| App sync and ledger kernel        | [shared/ledger-kernel.ts](shared/ledger-kernel.ts), [shared/sync-projection.ts](shared/sync-projection.ts), [worker/sync.ts](worker/sync.ts), [docs/sync-api.md](docs/sync-api.md)                                                   | Pure wallet commands, credit replay, L1/L2/L3 sync compatibility and QR pairing.                  |
| Sandboxed plugins                 | [shared/plugin-contract.ts](shared/plugin-contract.ts), [shared/plugin-mask.ts](shared/plugin-mask.ts), [worker/plugins/](worker/plugins/), [app/src/plugins/](app/src/plugins/), [docs/plugins.md](docs/plugins.md)                 | Lazy 7-table storage, scoped projections, opaque-origin UI Workers, proposals and remote hooks.   |
| AI tools and assistant            | [worker/ai/README.md](worker/ai/README.md), [worker/ai/mcp.ts](worker/ai/mcp.ts), [worker/ai/mcp-tools.ts](worker/ai/mcp-tools.ts), [worker/ai/assistant.ts](worker/ai/assistant.ts), [worker/ai/provider.ts](worker/ai/provider.ts) | Stateless `/mcp`, Skills/MCP Apps, 43-tool catalogue, multi-provider AI SDK and draft/apply flow. |
| Scheduling and delivery           | [worker/notify.ts](worker/notify.ts), [worker/channels.ts](worker/channels.ts), [worker/fx.ts](worker/fx.ts), [worker/integrations/](worker/integrations/)                                                                           | Reminder scheduling, 11+ outbound channels, inline email icons and FX history refresh.            |
| Storage evolution and portability | [worker/migrations/](worker/migrations/), [worker/migrate.ts](worker/migrate.ts), [worker/backup.ts](worker/backup.ts), [shared/importers.ts](shared/importers.ts)                                                                   | Expand-only SQL migrations, JSON/ZIP/encrypted backups and external ledger imports.               |

Read the owning module and its callers before changing a contract. Proposed designs belong in issues or pull requests until implemented.

## Web requests and state

### Dual bundles and routing

`app/src/main.tsx` splits the frontend into two isolated trees: `/public` renders `app/src/public/` with its own components and styles, while application pages and `/login` render `app/src/app.tsx` with `app/src/components/` and `app/src/views/`. Separating the bundles ensures private code and CSS never leak onto the public page.

Application routes are `/overview`, `/list`, `/calendar`, `/report`, `/wallet`, `/family`, `/family/people`, `/behalf`, `/assistant`, `/connect`, `/oauth/authorize`, `/settings`, `/settings/public` and `/cat/<category>`, plus plugin routes under `/plugins/*`. Unauthenticated visits to app pages redirect to `/login?next=<route>` (preserving query strings such as OAuth consent parameters). An unauthenticated visit to `/` opens `/public` when public sharing is enabled and `/login` otherwise; an authenticated visit to `/` opens the configured start page (defaulting to `/overview`).

[app/src/modules.tsx](app/src/modules.tsx) and [app/src/registry.ts](app/src/registry.ts) serve as the single registry of core modules and enabled plugin pages. The desktop sidebar, narrow-screen floating capsule dock and More arc ([app/src/components/MobileNav.tsx](app/src/components/MobileNav.tsx), [app/src/mobile-nav.ts](app/src/mobile-nav.ts)), command palette, number shortcuts and settings module toggles all read from this table.

On the server side, `worker/index.ts` dispatches API endpoints, `/mcp`, private ICS feeds and static assets. Each request and scheduled run executes inside `withLocaleScope()` ([worker/i18n.ts](worker/i18n.ts), backed by `AsyncLocalStorage`) so concurrent requests in different languages never collide. JSON request bodies flow through `readJson()` ([worker/http.ts](worker/http.ts)), returning localized `400` responses for malformed payloads; edge-cached outbound fetches pass through `edgeCache()` so only `2xx` responses are pinned.

### Public page customization

`/public` renders the owner's configured language (`settings.language`, else last seen `languageSeen`) after loading `/api/public`, falling back to the visitor's browser language if needed. Importantly, the public page displays each subscription's **full listed price**, not the owner's post-carpool net share: `maskForPublic()` ([shared/mask.ts](shared/mask.ts)) strips shared-plan rosters, member shares, notes, accounts and payment receipts so a plan fully reimbursed by friends does not appear free and no personal details escape.

`Settings.publicPage` stores header overrides (title, bio, avatar, theme toggle) and widget visibility/placement on a 12-column grid governed by [shared/public-layout.ts](shared/public-layout.ts) and [shared/public-metrics.ts](shared/public-metrics.ts). Widgets (calendar, tenure, treemap, dotted regions globe via `Globe.tsx`, sanitized change log) read exclusively from the masked state. [PublicPageEditor](app/src/views/PublicPageEditor.tsx) at `/settings/public` drives an iframe of `/public?preview` over same-origin `postMessage`, masking the draft client-side with `maskForPublic()` so live drag-and-drop previews work even while public sharing is disabled and require zero extra server endpoints.

### Browser store and live sync

`app/src/store.ts` owns authenticated state loading, optimistic mutations, offline cache fallback and sign-out cleanup. On `/` and `/login`, `boot()` waits for `/api/state` before choosing a destination so a `401` discards any stale cache instead of redirecting into the app. Unauthorized responses and sign-out clear the private ledger cache, offline data caches, local chat drafts and editor hand-offs while keeping display preferences and language. All browser storage keys pass through `storageKey()` to stay isolated under `BASE_PATH`.

Optimistic writes reconcile with the record returned by the server. When a write fails, the store rolls back locally and schedules a full snapshot refresh once no other writes are in flight, preventing a rollback from hiding a concurrent success. Preference writes update only `state.prefs` while preserving the ledger object identity, so memoized financial derivations do not recompute on view or zoom changes.

Every ledger mutation advances a monotonic `kv.rev` counter inside the same database transaction via triggers in [worker/migrations/0007_state_rev.sql](worker/migrations/0007_state_rev.sql). [shared/live-sync.ts](shared/live-sync.ts) polls `GET /api/rev` every 30 seconds while a tab is visible (and immediately on focus, visibility restore or reconnect), and broadcasts successful local writes to sibling tabs via a `BASE_PATH`-scoped `BroadcastChannel`. **Why polling instead of WebSockets or CRDTs?** Because Calends is a single-owner ledger: lightweight revision polling needs no persistent server-push infrastructure on Cloudflare Free tier, avoids collaborative CRDT complexity, and keeps open editor drafts undisturbed when remote changes arrive.

### UI patterns, localization and search

Shared UI primitives live in [app/src/components/ui.tsx](app/src/components/ui.tsx) (`CardTitle`, `IconButton`, `MetricCards`, `Hint`), [app/src/components/overlays.tsx](app/src/components/overlays.tsx) (stacked `Sheet` dialogs with keyboard submit and mobile pull-down dismissal via `sheet-drag.ts`, plus in-app `ask()` confirmation dialogs) and [app/src/components/ConfirmButton.tsx](app/src/components/ConfirmButton.tsx) (two-step arm-then-execute for destructive actions). Shared control height tokens live in [app/src/control-sizes.css](app/src/control-sizes.css). Snapshot exports (`CopyImageButton.tsx`, `app/src/snapshot.ts`) capture cards directly via `ClipboardItem` while excluding `data-snapshot-hide` controls. Keyboard navigation (`app/src/keyboard.ts`) supports `N`, `1-9`, `/`, `?`, `E` (in details), `Cmd/Ctrl+K`, `Cmd/Ctrl+B` and calendar arrows.

Supported languages are registered once in `LOCALES` ([shared/i18n.ts](shared/i18n.ts)), with 14 translated message directories (`TRANSLATED_LOCALES`) and regional variants such as `en-AU` inheriting strings via `fallbackChain()` (`zh-HK -> zh-TW -> zh-CN -> en`; others `-> en`) while retaining regional `Intl` formatting. Stored dates, API fields, CSVs and comparisons remain strict ISO `YYYY-MM-DD` / `YYYY-MM`; human-readable formatting flows through [shared/format.ts](shared/format.ts). `displayCurrencyDecimals()` controls display precision (zero decimals for JPY, KRW, VND, IDR, CLP, HUF, TWD, PYG, MGA, BIF and currencies with no Intl minor units), while `currencyDecimals()` keeps calculation/input precision fixed so display rules never round historical receipts or refunds. Display preferences `signedAmounts` (`flow()`) and `gainColor` (`--gain` / `--loss`) affect presentation only and are allow-listed in `maskForPublic()`.

Client-side search ([app/src/search.ts](app/src/search.ts)) matches names, symbols and codes case-insensitively and lazily loads `pinyin-pro` only for `zh-CN`, `zh-TW` and `zh-HK`, enabling full-pinyin, initial and mixed-syllable matching without burdening other locales.

## Billing and historical truth

**Why dated phases and explicit payments?** Rather than overwriting a single `price` column whenever a plan changes, `Subscription` ([shared/types.ts](shared/types.ts)) stores an ordered history of plan `phases` and recorded `payments`. Price increases, plan upgrades, region switches, pauses, gaps and overlaps remain intact forever. `shared/billing.ts` derives charges and forecasts from that history, and `shared/phases.ts` provides pure editing transitions used identically by the browser, Worker, sync engine and MCP tools. Top-level subscription fields mirror the final phase for convenience, while `phases` remain authoritative for the past.

### Billing modes and schedules

- **Prepaid (default)**: Charges occur at the start of each cycle. `rawCharges()` emits recorded payments and inferred historical charges, and `chargesBetween()` combines them with future projections.
- **Postpaid (`billing: 'postpaid'`)**: Bills fall on the next cycle boundary for the preceding service period `[previous boundary, this boundary)` and use `priceAt()` at `serviceDate`. Ending or switching mid-period prorates the final bill; pausing leaves the started period unprorated. Postpaid phases carry zero prepaid coverage (`billingPeriod()`, `stopSummary()`), and refunds are capped by the latest bill on or before the refund date.
- **Manual renewal (`renewal: 'manual'`)**: For recurring prepaid non-separate subscriptions, `nextDue` represents the first unpaid service boundary (`manualDueOf()`, `manualDue()`). The engine **never fabricates automatic charges on or after `nextDue`** until renewed; reminders fire according to `remindDays` and once on expiry day. Switching an auto-renew phase to manual (`preserveRenewalHistory()`) materializes inferred history before `nextDue`; switching back while due/overdue is rejected so no unpaid gap is invented. Renewals run through `renewManual()` (UI `RenewSheet` or MCP `change_plan action=renew`): `anchor: 'due'` continues seamlessly on the same phase, while `anchor: 'payDate'` (or changing cycle, currency, method, region or renewal mode) closes the old phase on `due - 1` and opens a new phase on the payment date.
- **Separate settlement (`settlement: 'separate'`)**: Handles bills paid late, merged or in advance (for example utilities or property fees). `settleBills()` generates bills strictly from the cycle rules; `settledBefore` (`trackingStart()`) marks earlier bills as inferred paid. Ordinary payments allocate first to explicit `Payment.periods` and then FIFO to oldest unpaid bills (with bounded cycle search and `allocation_pending` reporting if exhausted). Two reporting bases coexist without storing derived state: `chargesBetween()` provides **accrual** (by bill date, carrying `unpaid: 'due' | 'overdue'`) for reports, calendar and carpool dues, while `cashChargesBetween()` provides **cash** (by payment date) for wallet runway, accumulated cost (`netCost()`) and MCP spending history.

### Plan lifecycle, adjustments and linked models

- **Early renewals and upgrade credit**: `savePayment()` records an early ordinary charge with `Payment.serviceDate` and advances `nextDue` on the original billing anchor without moving the service period (`settleLegacyEarly()` interprets older records read-only). Mid-period same-currency upgrades between active prepaid plans expose `upgradeQuote()` and `upgradePlan()`, supporting either `reset` (credit applied to a fresh cycle) or `keep` (preserve old billing anchor with a prorated `adjust` payment).
- **Per-charge methods and splits**: Recorded payments support an override `methodId` or multi-source `funding` (`[{methodId, amount}]`, exclusive with `methodId` and `failed`, summing to the charge amount). `chargeSources()` attributes each share accurately in wallet runway and spending composition.
- **Renewal notice rules**: Per-phase `chargeLeadDays` and `cancelLeadDays` track advance-charging and cancellation deadlines; edits append to `renewalHistory` through `reconcileRenewalRules()` so historical inferred dates never shift.
- **Stops and refunds**: Early endings record `stop` (`cancelled` or `terminated`, plus optional `pausedAt`) alongside negative `refund` payments (`migrateLegacyRefunds()` normalizes legacy negative payments read-only). Undated stops (`at: null` via `stopUndated()`) omit `end`/`stop` so they project no future charges and stay out of stop-loss totals rather than pretending the stop happened today.
- **Second-hand transfers (`shared/transfers.ts`)**: `buy` (Bought) and `sell` (Sold) cash flows adjust true net cost without acting as recurring charges.
- **Usage meters (`shared/meters.ts`)**: Custom per-period or cumulative meters track usage, unit prices and aligned charts; `link: {subId, meterId}` shares a single source meter across related subscriptions (such as car insurance and an EV charger) while guarding the owner meter against deletion.
- **Bundles (`shared/bundle.ts`)**: Optional one-level `bundle: {parentId, follow?}` links zero-cost perks or follow-along child plans to a non-proxy parent subscription, inheriting cycle/status behavior when `follow` is enabled and blocking parent deletion while children exist.
- **Perks and resales**: `Subscription.perks` tracks included non-subscription entitlements (API credits, quotas, vouchers) and can activate a perk into a linked subscription atomically; `Subscription.resales` records resale cash receipts against the entitlement date and posting subscription to compute true net cost or gain.

### Multi-currency and missing-FX truth

[shared/fx.ts](shared/fx.ts) separates **dated historical FX** (used for past charges and receipts) from **current FX** (used for forecasts and balances). When a recorded payment carries an actual card `settled` amount and currency, that amount takes precedence. Merged separate-settlement charges retain per-payment `valuationParts` so each piece converts on its own settlement date.

**Why never turn missing rates into zero?** If a currency lacks a usable FX rate, conversion returns `NaN` internally, JSON/MCP endpoints emit `null`, and display aggregates use [shared/fx-total.ts](shared/fx-total.ts) (`{value, incomplete, unconverted, known_total}`). This prevents silently understating spend or misreporting a zero balance when an upstream FX lookup failed or a custom currency has no rate.

### Shared plans, people and proxy payments

One private `people` roster (optional square PNG/WebP avatar up to 128x128 and 64 KiB) backs both owner-organized shared plans and proxy payments made on behalf of others.

Shared plans ([shared/carpool.ts](shared/carpool.ts), [shared/receivables.ts](shared/receivables.ts)) separate plan billing from member collection via `Share.rule` (`{billEvery, fee, currency}`) and `collectionAnchor()`. Each member supports dated `feeHistory`, period-keyed `Receipt`s (record, skip, prepay, waive), independent per-plan `account` labels, and explicit `leaveRefund`. Opening settlements and legacy receipt shapes normalize read-only via `migrateReceivables()` ([shared/receivables-legacy.ts](shared/receivables-legacy.ts)). Proxy subscriptions track cash fronted for someone else and are excluded from personal spending, trends, tenure and annual review lists.

### Wallets, runway, fallback, fees and points

Wallet balances represent calibrations: `balance` as of `balanceAsOf`. `runwayFor()` ([shared/billing.ts](shared/billing.ts)) includes charges on the calibration day and subtracts charges dated afterwards (a future `balanceAsOf` behaves as today). Optional `balanceExpires` (inclusive day) models expiring balances such as prepaid SIM credit: charges on that day still draw from the balance, then any positive remainder is forfeited (`Runway.expiring`) and later charges become shortfall. `liveExpiry()` ignores expiry dates earlier than `balanceAsOf`, avoiding manual cleanup after a fresh top-up.

Wallet balance edits flow through the pure [ledger kernel](shared/ledger-kernel.ts) and worker adapter [worker/method-commands.ts](worker/method-commands.ts): `POST /api/methods/:id/top-up` and `/calibrate` freeze preview fingerprints, apply credits on the operation date, and record credit checkpoints so late sync payments replay cleanly or surface an explicit conflict. Explicit calibration ends a credit chain; missing FX disables top-ups rather than saving a non-finite estimate.

Payment methods support three optional extensions:

- **Single-hop fallback (`fallbackMethodId`)**: Links a channel to at most one destination card (writes reject self-references, cycles and multi-hop chains). Inferred and forecast charges consume the channel's unexpired balance first and route the remainder to the destination card; the channel shows its switch date, while the destination merges direct and fallback draws for shortfall planning.
- **Predicted fee (`fee`)**: Stores a percentage plus optional fixed fee (in a configured currency, optionally `foreignOnly`). Each positive charge piece pays its own card's fee rate. Recorded `settled`, splits or proxy debits always take precedence so fees are never double-counted.
- **Points wallets (`points`)**: Available for new configuration on `prepaid` and `giftcard` methods only (while `kind: "crypto"` is labeled "Prepaid card" in the UI). Stores a display unit and fixed conversion rate per wallet currency unit. **Balances, top-ups and subscription amounts are always persisted in fiat wallet currency**; points exist strictly at the input and display boundaries so exchange rates, totals and older clients stay exact without a second currency system.

Deleting or merging a payment method routes through `deleteMethodData()` ([shared/ledger-edit.ts](shared/ledger-edit.ts)) inside one transaction across subscriptions, phases, per-charge overrides, `funding` splits, `fallbackMethodId` links and `defaultMethodId` (returning `409 in_use` if referenced without a migrate/clear choice). `maskForPublic()` omits balances, top-ups, cashback, fallback links, fees and points.

### Scope reports

[shared/scope-report.ts](shared/scope-report.ts) exposes pure `scopeReport(state, subs, today)` and `monthReport(state, month, today)` builders, both computing owner-share figures with `chargeValue()` and excluding proxy subscriptions. Missing FX yields `null` headline figures alongside `incomplete`, `fx_missing` and `unconverted` entries.

`yearOutlook(state, today, year?)` powers calendar-year totals, paid vs pending splits, same-period comparisons and drivers; `yearReview()` powers the shareable annual review (net cash including refunds and transfers, while counting service debits separately). On the main report page ([app/src/views/Report.tsx](app/src/views/Report.tsx), [app/src/components/ReportCharts.tsx](app/src/components/ReportCharts.tsx)), `paymentMethodGroups()` ([shared/payment-groups.ts](shared/payment-groups.ts)) groups cards by ID (disambiguating identical names by last four digits), and [shared/chart-data.ts](shared/chart-data.ts) derives the three-level funds-flow Sankey (`flowLevels`, `flowLayout`, `flowShares`), category radar (`shareProfile`), monthly waterfall and region globe (`regionSpend`). The 60-day checkup ([shared/metrics.ts](shared/metrics.ts), `pendingRenewals()`) separates automatic charges, unpaid separate-settlement bills and optional manual renewals.

## Persistence and migration

`worker/store.ts` is the persistence layer over D1 (Cloudflare) or `node:sqlite` (Docker/Node):

| Storage                                                     | Contents                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscriptions`, `methods`                                  | JSON records keyed by ID with timestamps; `updatedAt` enforces `If-Match` optimistic concurrency.                                                                               |
| `kv`                                                        | Settings, people roster, preferences, current FX, private config/tokens (`autobackup`, `telemetry`, `cf-update`), `rev` and `assistant-apply:*` idempotency keys.               |
| `fx_daily`                                                  | Dated exchange-rate snapshots and source tags.                                                                                                                                  |
| `sessions`, `passkeys`, `auth_challenges`, `login_attempts` | Owner authentication, WebAuthn credentials and IP rate-limit counters.                                                                                                          |
| `notify_log`                                                | Reminder delivery log with lease-guarded deduplication keys.                                                                                                                    |
| `chats`                                                     | Stored in-app assistant conversations (capped at 1.8 MB UTF-8 below D1's 2 MB row limit).                                                                                       |
| `files`                                                     | File-center metadata: SHA-256 hash, name, type, size, PDF page count and soft links `(sub_id, kind, date, receipt_id, receipt_group)`.                                          |
| `oauth_*`, `write_cas`                                      | OAuth 2.1 clients, codes, grants (`0012_oauth.sql`) and revision write-CAS guard (`0012_write_cas.sql`).                                                                        |
| `sync_*`, `command_receipts`, `method_credit_checkpoints`   | Mobile sync metadata, per-object change log, pairing code, sync tokens and wallet replay receipts (`0009`, `0010`, `0013`, `0014`, `0016`).                                     |
| `plugins`, `plugin_*`                                       | Seven lazy-created tables for installed plugins ([worker/plugins/migrations/0001_init.sql](worker/plugins/migrations/0001_init.sql)), absent when no plugin was ever installed. |

### Schema evolution and concurrency

SQL migrations in `worker/migrations/` are strictly **expand-only** so a new Worker release can coexist safely with a rolling or prior release. `scripts/migrations.mjs` generates `worker/migrations.gen.ts` during builds, and `ensureMigrated()` ([worker/migrate.ts](worker/migrate.ts)) applies missing migrations before database-backed requests (including recovering legacy table declarations safely under concurrent startup). Pure JSON additions normalize idempotently on read (`migrateStored()`, `migrateReceivables()`).

Read-modify-write paths run inside a `kv.rev` write guard (`write_cas`, retrying once on conflict and otherwise returning `409 write_conflict`), while whole-record web saves bind to the loaded subscription `updatedAt` or payment method hash via `If-Match`.

### File center

[worker/files.ts](worker/files.ts) and [shared/files.ts](shared/files.ts) store attachments content-addressed by SHA-256 (`files/<sha>`, browser thumbnails under `thumbs/<sha>`) in Cloudflare R2 or Docker `/data/files` ([docker/r2.mjs](docker/r2.mjs)). Uploads accept only PDF, PNG, JPEG and WebP verified by magic bytes (10 MB per file, `FILES_LIMIT_MB` total defaulting to 300 MB), and orphan blobs are swept 30 days after the last row disappears.

Files link softly to `sub`, `contract`, `charge` or `receipt` (`receipt_id` added in `0011_file_receipts.sql`). Bundled multi-receipt uploads (`POST /api/files/bundle-receipt`) assign a shared `receipt_group` (`0015_file_receipt_group.sql`) so one receipt image attached across related entries does not trigger false duplicate warnings (`dupReceipt`). Deleting a subscription runs `orphanFilesStmt()` in the same transaction so documents survive unlinked with a snapshot of their former anchor. `fileCoverage()` derives missing-document slots read-only; `GET /api/backup?files=1` exports a ZIP containing JSON plus blobs, and the browser renders PDFs with bundled `pdfjs-dist` CMaps, standard fonts and WASM assets served from `/assets/pdfjs-<version>/`.

### Backups and external imports

[worker/backup.ts](worker/backup.ts) exports versioned JSON backups containing subscriptions, methods, people, settings, FX history, file metadata (v4+) and installed plugins (v6 when plugins exist; stays v4 when none are installed). Credentials, sessions, tokens and server-only receipts are excluded.

[worker/autobackup.ts](worker/autobackup.ts) uploads gzipped AES-256-GCM archives ([shared/backup-crypto.ts](shared/backup-crypto.ts)) to S3-compatible storage ([worker/s3.ts](worker/s3.ts)) or WebDAV ([worker/webdav.ts](worker/webdav.ts)) via [worker/integrations/backup.ts](worker/integrations/backup.ts). The browser derives the encryption key from the owner's passphrase via PBKDF2-SHA256 so neither the passphrase nor a KDF run ever reaches the Worker. Scheduled runs trigger when `kv.rev` changed (after at least 1 hour) or daily, with content-hash deduplication, exponential failure backoff (15 min to 6 hr), retention pruning and a mandatory `-before-restore` safety backup before destructive restores.

External imports (CSV, Wallos ZIP/SQLite databases) parse entirely inside the browser via lazy SQLite/WASM ([app/src/import-file.ts](app/src/import-file.ts), [shared/import-backup.ts](shared/import-backup.ts), [shared/importers.ts](shared/importers.ts), [shared/import-ledger.ts](shared/import-ledger.ts)) using allow-listed columns, rejecting oversized files and pending WALs, and mapping unknown icons safely via [shared/icon.ts](shared/icon.ts). External sources set `estimateFrom` so `chargesBetween()` does not fabricate history before the import boundary while `billingPeriod()` still computes current coverage and refunds accurately.

## App sync

Self-hosted servers update independently (including automatic updates) while users may run older iOS or Android builds. The sync layer therefore projects older client views, preserves unknown/newer fields on compatible edits and refuses destructive writes rather than corrupting data. [docs/sync-api.md](docs/sync-api.md) is the wire protocol specification.

Compatibility evolves across three levels:

1. **L1, kernel (`shared/ledger-kernel.ts`)**: Pure wallet command and credit-replay rules with zero I/O or clocks. Clients may hot-update the kernel while `describeLedgerKernel()` matches their ABI (`LEDGER_KERNEL_ABI = 1`) and storage features (`[]`).
2. **L2, host and storage (`shared/sync-projection.ts`, `shared/sync-check.ts`)**: Defines `BASELINE_FIELDS` and representation projection. Older clients writing compatible updates preserve newer fields (`fallbackMethodId`, `fee`, `points`, etc.); deleting a card referenced by a hidden field or changing a points wallet's currency from an older client fails closed with `lossy_write`.
3. **L3, wire protocol (`/api/sync/v1`)**: Additive features use capability flags; any future incompatible change must live on `/api/sync/v2` alongside v1.

Sync is **dormant by default**: migrations create only tables, and [worker/sync-mode.ts](worker/sync-mode.ts) installs change-tracking triggers and backfills `sync_objects` only when the first sync token is issued (`mode = tokens`) or a hosting layer calls `enableSync(env)` (`mode = hosted`). Revoking the last token drops the triggers again.

Native apps pair via a hashed, 5-minute, single-use QR code (`POST /api/sync/pair`, redeemed at `POST /api/sync/v1/pair/redeem`, [worker/sync-pair.ts](worker/sync-pair.ts)), sync ledger snapshots and operations via `GET /api/sync/v1/hello` and `POST /api/sync/v1/sync`, and access File Center attachments through `/api/sync/v1/files` using the same dedicated sync Bearer token (cookies and MCP tokens are rejected). Migration `0016_command_receipts.sql` stores server-only idempotent command receipts and wallet credit checkpoints outside backups; [worker/sync-store.ts](worker/sync-store.ts) executes batches on an in-memory snapshot and commits atomically with `kv.rev` and checkpoint guards. Docker/Node installs additionally expose an in-process SSE head-change stream at `GET /api/sync/v1/live` ([worker/live.ts](worker/live.ts), [shared/live-protocol.ts](shared/live-protocol.ts)). Hosting layers integrate via [worker/hosting.ts](worker/hosting.ts).

## Authentication, public data and AI

### Owner authentication and HTTP security

[worker/auth.ts](worker/auth.ts) owns `SETUP_TOKEN` first-run setup, salted password hashes, WebAuthn Passkeys (supporting both conditional autofill and explicit button login, deriving RP ID/origin from `SITE_URL` behind reverse proxies), session cookies, device renaming/revocation and per-IP login rate limiting (6 failures per 15 minutes using Cloudflare `cf-connecting-ip` or Docker's sanitized visitor address). Private ICS feeds authenticate via their own constant-time-compared read-only token before touching mutable state.

[worker/security-headers.ts](worker/security-headers.ts) applies `Content-Security-Policy: frame-ancestors 'self'; frame-src 'self'`, `X-Frame-Options: SAMEORIGIN` and a Report-Only CSP pinning the inline theme script hash in `app/index.html` (mirrored for static-first Cloudflare routes by `app/public/_headers`). Right after deployments, the Worker turns HTML SPA-fallback answers under `/assets/` into uncached `404`s and `app/index.html` retries entry-module loads while the first screen is blank.

### Network egress and SSRF guards

Outbound requests split into two explicit tiers in [worker/egress.ts](worker/egress.ts):

- **First-party (`egressFirstParty()`)**: Used for owner-configured webhooks, S3 and WebDAV. Allows `http:`, LAN hosts and custom ports while rejecting header injection (CR/LF/NUL) and enforcing a 15 s timeout.
- **Public-only / Plugin (`worker/url-guard.ts`, `egressPlugin()`)**: `/api/img` refuses loopback, private, link-local, CGNAT, metadata and embedded-IPv6 literals across every manual redirect hop. `egressPlugin()` adds exact host allow-listing, `.lan`/`.home`/`.arpa` blocking, default-port HTTPS only, same-host redirects (max 3), 1 MiB streamed body caps, 10 s timeouts and per-host circuit breakers.

### Sandboxed 3-tier plugins

[shared/plugin-contract.ts](shared/plugin-contract.ts) defines manifest schemas, SemVer 2.0.0 rules, capability risk assessment (`assessPluginRisk()`), and declarative theme/card/locale/webhook validators; [shared/plugin-mask.ts](shared/plugin-mask.ts) (`maskForPlugin()`) enforces explicit per-scope projections (never leaking notes, accounts, proxies, files or settings). See [docs/plugins.md](docs/plugins.md) for the authoring specification and [`@calends/plugin-sdk`](packages/plugin-sdk/README.md) for SDK helpers.

- **Zero-overhead dormant storage**: Plugin state lives in 7 tables created lazily in the same transaction as the first install or plugin-bearing backup restore (`worker/plugins/schema.ts`). When `plugins:rev === 0`, reads and scheduled runs stop after a single `kv` check. Every row carries a random `etag` verified by named SQL `CHECK` constraints (`plugin_guard_cas`, `plugin_guard_quota`, `plugin_guard_rate`, `plugin_guard_live`) inside transactional batches.
- **Tier 1 (declarative)**: Theme packs, locale overlays (unable to override security-critical key namespaces) and declarative webhook templates sent via `egressPlugin()`.
- **Tier 2 (sandboxed code & native UI)**: One-shot cards and long-lived surfaces (`nav.page`, `family.mode`, `family.view`, `subscription.section`, `person.section`, `sheet`) execute inside hidden `sandbox="allow-scripts"` opaque-origin Workers (`SESSION_CORE`, falling back to the nonce-bound `worker-host` frame when opaque-origin Workers are blocked). Plugin code never touches the main thread or raw HTML: it emits bounded node trees validated by [shared/plugin-ui.ts](shared/plugin-ui.ts) and rendered with native components by [NativeRenderer.tsx](app/src/plugins/NativeRenderer.tsx). Writes to ledger records require a single-use click permit and non-destructive host-built tickets ([worker/plugins/proposals.ts](worker/plugins/proposals.ts), [ProposalSheet.tsx](app/src/plugins/ProposalSheet.tsx)) with 500 ms confirm arming.
- **Tier 3 (remote hooks & distribution)**: Optional HMAC-signed webhooks (`fxProvider`, `notifyChannel`, `backupStore`, `importerParser`, opt-in `outbox`) run over `egressPlugin()` with write-only `signingSecret` secrets. Built-in curated bundles ([worker/plugins/catalog.ts](worker/plugins/catalog.ts)) ship inline; optional Ed25519-signed registries ([worker/plugins/registry.ts](worker/plugins/registry.ts)) and pinned GitHub SemVer tag installs ([worker/plugins/github.ts](worker/plugins/github.ts)) enforce source-origin lock, revocation lists, risk-expansion re-consent and a single-version rollback slot.

### MCP, OAuth 2.1 and in-app assistant

[worker/ai/mcp.ts](worker/ai/mcp.ts) serves stateless Streamable HTTP at `/mcp` (`POST` JSON-RPC, `204` on `DELETE`, browser `GET` redirects to `/connect`). It accepts both SHA-256-hashed static Bearer tokens (`sub_*`) and OAuth 2.1 access tokens (`cal_at_*`) issued by [worker/oauth.ts](worker/oauth.ts) (`0012_oauth.sql`), which implements RFC 9728/8414 discovery metadata, dynamic client registration (`POST /oauth/register`) and `https://` Client ID Metadata Documents, PKCE `S256`, RFC 8707 `resource` binding, refresh rotation and owner scope downgrade on `/oauth/authorize`.

The endpoint also publishes **Skills over MCP** (`skill://calends-ledger/SKILL.md`, [worker/ai/mcp-skills.ts](worker/ai/mcp-skills.ts)) and self-contained **MCP Apps** (`ui://calends/*.html`, [worker/ai/mcp-apps.ts](worker/ai/mcp-apps.ts), zero-network CSP with `postMessage` bridge).

The shared catalogue in [worker/ai/mcp-tools.ts](worker/ai/mcp-tools.ts) contains **43 core tools** (18 read, 25 write; plus optional opt-in plugin meta-tools when enabled), documented in [worker/ai/README.md](worker/ai/README.md). External MCP write tokens execute directly unless `dry_run: true` is passed; by contrast, the built-in assistant ([worker/ai/assistant.ts](worker/ai/assistant.ts)) forces **every** write call into `dry_run` proposals joined in an in-turn overlay, runs up to 12 tool rounds, pins resolved/generated IDs and a review fingerprint into confirmation cards, and commits only through `POST /api/assistant/apply` with 7-day idempotency keys (`assistant-apply:<sha256(key)>`) and post-commit read-back verification ([shared/assistant-result.ts](shared/assistant-result.ts)). Multi-provider streaming and model discovery run through Vercel AI SDK in [worker/ai/provider.ts](worker/ai/provider.ts) and [shared/ai-providers.ts](shared/ai-providers.ts). File tools (`worker/ai/file-tools.ts`) issue single-use 15-minute upload/download links (`file-ticket:<sha256(token)>`).

AI tools **deliberately exclude** passwords, Passkeys, sessions, MCP/ICS/OAuth tokens, AI provider keys, backups/restores/imports, whole-ledger deletion and outbound notification addresses or secrets (allowing only enable toggles for existing channels).

## Deployment and background work

### Cloudflare and Docker/Node parity

[scripts/local-config.mjs](scripts/local-config.mjs) resolves `CALENDS_LOCAL` (default `local/`) so personal Wrangler configs and `public/` asset overrides live outside the tracked tree.

Cloudflare runs the Worker directly with D1, R2, bundled static assets and Cron Triggers. Docker and systemd installs run the **exact same Worker** inside one Node process (zero `node_modules` in the image via `npm run build:docker`): [docker/entrypoint.mjs](docker/entrypoint.mjs) forces `TZ=UTC`, guards against accidentally starting against an empty replaced volume, runs `ensureMigrated()`, executes the scheduled handler every 15 minutes and drains `waitUntil` cleanly on `SIGTERM`. [docker/d1.mjs](docker/d1.mjs) wraps `node:sqlite` with transactional `batch()`, [docker/r2.mjs](docker/r2.mjs) maps object storage to `/data/files`, [docker/assets.mjs](docker/assets.mjs) serves static assets and SPA fallback, and [docker/front.mjs](docker/front.mjs) enforces gzip, sanitized `CF-Connecting-IP` ([docker/client-ip.mjs](docker/client-ip.mjs), `TRUST_PROXY`) and route-specific request body caps (64 KB auth/OAuth, 11 MB files, 15 MB `/mcp`, 20 MB backup/import/chat, 4 MB default). Persist the entire `/data` volume; it keeps the legacy Miniflare SQLite path so older images remain compatible.

### Scheduled jobs and reminders

Both runtimes share the scheduled handler in `worker/index.ts`. Every 15 minutes, [worker/notify.ts](worker/notify.ts) checks reminders against each owner's local send time using a 10-minute deduplication lease (`SEND_LEASE_MS`) and 3-retry budget, then evaluates whether an automatic backup is due. At the top of each UTC hour it refreshes/backfills FX rates, sweeps expired OAuth rows, file tickets and orphan blobs/plugin rows, and flushes daily telemetry.

Default and per-subscription reminder leads share `REMIND_DAYS` (`-1` mutes standard reminders). Outbound email uses Cloudflare's native `EMAIL` binding or Docker's [docker/smtp.mjs](docker/smtp.mjs) adapter (`SMTP_PASS` cleared from `process.env` after boot, safe timeouts treating `DATA 250` as committed). Because email clients drop inline SVGs, [worker/email.ts](worker/email.ts) maps icon-library assets to PNG copies generated by [scripts/email-icons.mjs](scripts/email-icons.mjs) under `/mail/` and embeds them as `cid:` inline attachments.

### Signed self-updaters and fork sync

[app/src/update-check.ts](app/src/update-check.ts) and [shared/version.ts](shared/version.ts) check GitHub `releases/latest` (throttled to 6 hours per device, 5 minutes in Settings) with no credentials or ledger data, extracting localized release-note excerpts via `releaseNotesByLocale()`. Three installation modes support Ed25519-signed one-click updates and automatic/manual rollback verified against the pinned public key in [shared/release-key.ts](shared/release-key.ts):

- **systemd one-line installer (`install.sh`, `docker/updater.mjs`)**: Keeps `calends.service` unprivileged (`DynamicUser=yes`). An isolated host path/timer service reads minimal inbox requests, verifies `release-manifest.json` + `.sig`, backs up SQLite before restart, verifies health/version and rolls back code and DB together on failure.
- **Docker (`docker/supervisor.sh`, `docker/updater.mjs`)**: Stages verified releases inside `DATA_DIR/updater/releases/<version>` with an atomic `current` symlink (no `docker.sock` required), yields automatically to a newer pulled image on boot, and disables cleanly via `CALENDS_IN_APP_UPDATE=0`.
- **Cloudflare Workers (`worker/cf-updater.ts`, `shared/cf-update.ts`)**: Uses bounded steps (6 files / 512 KiB max per step via HTTP `Range` over `calends-cf-assets-<version>.bin` and `assets-upload-session`) to fit Free and Paid plan limits, preserves secret bindings with `keep_bindings`, records `previousVersionId` for rollback and marks `skippedVersion` so auto-updates do not reinstall a rolled-back release. Do not mix this with Git / Workers Builds auto-deploy.

Forks can fast-forward their default branch cleanly using [.github/workflows/sync-upstream.yml](.github/workflows/sync-upstream.yml) (strictly `--ff-only`, skipped on `imetn/calends`, opt-in schedule via `CALENDS_AUTO_SYNC=true`).

### Telemetry

[worker/telemetry.ts](worker/telemetry.ts) and [shared/telemetry.ts](shared/telemetry.ts) send anonymous daily aggregates once per day to `telemetry.calends.date`: random install ID, app version, runtime, UI language and daily counts of opens, page views, assistant messages and MCP calls. Never sends subscription names, prices, payments, notes or user text. Disable in Settings or force off and hide via `CALENDS_TELEMETRY=0` or `DO_NOT_TRACK=1`.

## Making a change

Local development runs Vite on port 5173 proxying API requests to the Worker on port 8787 (see [CONTRIBUTING.md](CONTRIBUTING.md) for setup, E2E and stress-capture scripts). Check commands proportional to the change are summarized in [docs/code-standards.md#verification](docs/code-standards.md#verification).

When a documented architecture contract or boundary changes, update the owning section here alongside the code and tests. Link source files and symbols rather than duplicating volatile implementation details.
