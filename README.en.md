<p align="center">
  <img src="app/public/icons/logo.svg" width="96" height="96" alt="Calends logo" />
</p>

<h1 align="center">Calends</h1>

<p align="center">
  Track subscription charges, shared payments and prepaid balances on your own server.
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong> | <a href="README.tr.md">Türkçe</a>
</p>

<p align="center">
  <a href="https://calends.date/en/">Website</a> |
  <a href="https://demo.calends.date">Live demo</a> |
  <a href="https://docs.calends.date/en/">Docs</a> |
  <a href="#quick-start">Quick start</a> |
  <a href="#ai--mcp">AI &amp; MCP</a>
</p>

<p align="center">
  <img src="docs/screenshots/overview.png" alt="Calends overview" width="50.89%" align="top" />
  <img src="docs/screenshots/timeline.png" alt="Calends subscription timeline with billing periods, plan changes and payment methods" width="46.11%" align="top" />
</p>
<p align="center"><sub>Overview and subscription timeline — Fictional demo data</sub></p>

---

## Billing and payment history

Track what you pay, when it renews, and who owes you. Calends brings subscriptions, shared plans and prepaid balances into one private, single-owner ledger, with an optional read-only public page and AI access through MCP.

- **Flexible billing** — monthly, yearly, custom cycles and lifetime purchases, with optional contract terms and renewal notices independent of billing, trials, intro prices, bonus periods, pauses, postpaid billing, separate bill/payment tracking, advance charging and cancellation deadlines.
- **Usage meters** — track per-period usage or cumulative readings in any unit, with shared meters across subscriptions, usage metrics, aligned charts and usage in charge records.
- **Billing history** — keep price, plan and region changes, gaps and overlapping subscriptions, with clear separation of current vs. scheduled price changes and linked bundle subscriptions; upgrades can credit the unused part of the old plan. See total spent, actual monthly cost and every charge.
- **Transfers and split payments** — count second-hand takeovers and resales in net cost, and split a charge across multiple payment methods.
- **Multiple currencies** — historical exchange rates for past charges, current rates for forecasts, and your choice of display currency.
- **Balances and shared plans** — track prepaid credit, gift cards, prepaid cards, points wallets and phone credit, estimate when balances run out, route exhausted channels to a single-hop fallback card, model predicted foreign transaction fees and manage payments for friends. Shared plans have dated collection rules, member overrides, per-period receipts with skipped-period collection, prepayments and waivers, overdue tracking and exit refunds; the member sheet uses a monthly period grid with receipt details on click, prepayments and waivers, while people have private avatars, custom colors and a separate account for each plan.
- **Reports and calendar** — spending trends, a daily heatmap with optional 3D bars, cash vs. accrual, funding flows, region and category profiles, prepaid value, cancellation savings, subscription checkups and a shareable year in review. Includes month/year calendars and a private ICS feed.
- **Search** — find Chinese names by full pinyin, initials or mixed syllables in the subscription list, command palette and pickers.
- **Included perks and resale proceeds** — track non-subscription perks (quotas, API credits, vouchers), activate them into linked or promo-to-full-price subscriptions, and record resale cash to see real net cost or net gain.
- **Renewal reminders** — email (including native SMTP with inline icons on Docker/Node), Telegram, Lark/Feishu, DingTalk, WeCom, Slack, Discord, Bark, ntfy, ServerChan and custom webhooks.
- **AI assistant and MCP** — built-in multi-session assistant with single and batch confirmation cards, rich card previews and plugin actions, plus a stateless MCP endpoint with OAuth 2.1, scoped tokens, MCP Apps, Skills and `dry_run` write previews.
- **Files** — keep invoices, receipts and contracts with subscriptions, link them to charges or contract terms, preview images and PDFs, and export a full backup with file content.
- **Import external ledgers** — preview and import CSV files, ZIP backups and databases from Wallos and other services in your browser.
- **Public page editor** — arrange widgets on a grid canvas and customize the header of your read-only public page.
- **Automatic encrypted backups** — back up to S3-compatible storage or WebDAV with passphrase-based encryption, rolling retention and a safety backup before restoring or replacing a ledger.
- **Storage, sync and updates** — password and passkey sign-in, remote device sign-out, QR / pairing-code sync with Calends mobile apps directly against your own server (real-time push, dedicated sync-only tokens), optional public sharing with server-side masking, JSON backup/restore, CSV import/export and signed in-app one-click updates, optional auto-updates and one-click rollback across Cloudflare Workers, Docker and systemd. Available in 14 languages, with Australian English regional formatting.

## Quick start

Want a look first? [Try the live demo](https://demo.calends.date).

### Cloudflare

[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/imetn/calends), add a long random `SETUP_TOKEN` secret to the Worker, then open its URL, enter the token and set your password. To deploy from source, see the [Cloudflare guide](docs/self-hosting.md#cloudflare-from-source).

### Docker

```bash
curl -fsSL https://raw.githubusercontent.com/imetn/calends/main/docker/compose.prebuilt.yml -o compose.yml
docker compose up -d
docker compose logs calends
```

Open `http://localhost:8787/`, enter the setup token from the logs and set your password.

### One-line install

On Debian or Ubuntu with systemd:

```bash
curl -fsSL https://calends.date/install.sh | sudo bash
```

Calends starts on `127.0.0.1:8787`; point your own reverse proxy at it. Run the same command to upgrade.

For upgrades, HTTPS, configuration and other options, see the [self-hosting guide](docs/self-hosting.md).

### Let AI deploy it for you

Copy this prompt to an AI coding assistant that can run commands (such as Claude Code or Codex):

```text
Deploy Calends (https://github.com/imetn/calends), a self-hosted subscription ledger, for me:
1. Ask whether I want Cloudflare Workers or Docker, then read README.en.md and docs/self-hosting.md to deploy it.
2. Give me the URL and how to retrieve the setup token, and wait while I set a password in the browser; never ask me to paste passwords or tokens into chat.
3. Guide me through connecting MCP (OAuth 2.1 or a read/write token) on the AI access page (/connect).
4. If I ask you to import subscriptions from email, gather every receipt and renewal notice (name, price, currency, cycle, start date, payment method) and preview each one with dry_run for confirmation before adding it.
```

## AI & MCP

Ask “What renews next week?”, “How much did I spend this year?” or “Netflix went up to $17.99 from today.” Calends provides 43 tools over a stateless [MCP](https://modelcontextprotocol.io) endpoint at `/mcp` using Streamable HTTP.

On the **AI access** page (`/connect`), authorize clients with **OAuth 2.1** or create a read-only or read/write token. Opening `/mcp` in a browser takes you to this page; MCP clients use the `/mcp` endpoint:

**Claude Code**

```bash
claude mcp add --transport http calends https://your-domain/mcp --header "Authorization: Bearer <token>"
```

**Codex**

```bash
export CALENDS_TOKEN='<token>'
codex mcp add calends --url https://your-domain/mcp --bearer-token-env-var CALENDS_TOKEN
```

Keep `CALENDS_TOKEN` available in the environment that launches Codex. Tools cover subscriptions, spending, trends, receivables and insights, plus changes to prices, plans, status and payments. Every write tool supports `dry_run` previews, while the built-in assistant always asks for confirmation via single or batch cards before applying writes; AI access can be turned off in Settings.

The built-in assistant supports provider presets including DeepSeek, OpenAI, Anthropic, Gemini and Ollama, plus custom OpenAI- and Anthropic-compatible endpoints.

## Plugins

Browse official and third-party plugins in the built-in marketplace for themes, translations, host-rendered native cards and calendars, subscription detail slots, standalone pages and remote hooks. Plugin writes use version checks and confirmation proposals, and declared plugin actions can be discovered and run through the built-in assistant and MCP. See the [plugin developer guide](docs/plugins.md) and [`@calends/plugin-sdk`](packages/plugin-sdk/README.md).

## Privacy

Calends sends anonymous usage statistics once a day to [telemetry.calends.date](https://telemetry.calends.date): a random install ID, the app version, how it runs (Cloudflare, Docker/Node or the installer), the interface language and daily counts of app opens, page views, assistant messages and MCP tool calls. It never sends subscription names, prices, payments, notes, account details or anything you type. The counts are sent by your own server; the browser only reports page views to it.

Turn it off under Settings → Anonymous usage stats, or set `CALENDS_TELEMETRY=0` (or `DO_NOT_TRACK=1`) when deploying, which hides the entire group in Settings. Development builds never send.

## Contributing

Bug reports, translations and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, checks and contribution guidelines.

Start with the [architecture](ARCHITECTURE.md) and [code standards](docs/code-standards.md) before changing a subsystem. Coding agents use [AGENTS.md](AGENTS.md); `CLAUDE.md` imports the same instructions.

Built with React 19, Vite, HeroUI / React Aria, shadcn/ui and Cloudflare Workers + D1 (SQLite). Billing, exchange rates and other domain logic are shared between the browser and Worker in `shared/`.

Translations live in `shared/locales/<locale>/<namespace>.json`, with English and Simplified Chinese as the source languages.

## About the name

_Calends_ were the first day of every Roman month, when accounts were settled and debts called in. It is also where the word _calendar_ comes from.

## License

Calends is open source under the MIT License; see [LICENSE](LICENSE). You may use, modify and redistribute it, including commercially, provided you retain the copyright and license notices in copies or substantial portions of the software. If you fork Calends, please use a distinct name and credit Calends as the upstream source so users can distinguish your version from this project.

The Latin letters and numerals use Xiaomi's [MiSans Latin](https://hyperos.mi.com/font/en/), bundled unmodified in `app/public/fonts/` under the [MiSans license](https://hyperos.mi.com/font/en/download/); it is not covered by the MIT License and may not be modified or redistributed on its own.
