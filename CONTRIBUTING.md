# Contributing to Calends

Thanks for helping! Bug reports, translations and pull requests are all welcome.

See [ARCHITECTURE.md](ARCHITECTURE.md) for subsystem boundaries and [docs/code-standards.md](docs/code-standards.md) for engineering conventions. Coding agents use [AGENTS.md](AGENTS.md); `CLAUDE.md` imports it so instructions live in one place.

## Getting started

Use a current Node.js 24.x release (matching CI and Docker). Add `DEV_BYPASS_AUTH=1` to a local `.dev.vars` file without overwriting existing entries; it skips login only in development. Then run:

```bash
npm ci
npm run db:migrate:local
npm run dev   # http://127.0.0.1:5173/
```

Vite serves the UI on port 5173 and proxies API calls to the Worker on port 8787. Local state lives under `.wrangler/state`. Set `CALENDS_LOCAL` to keep personal Wrangler configuration and `public/` overrides outside the checkout (default `local/`); see [personal Cloudflare configuration](docs/self-hosting.md#personal-cloudflare-configuration).

Before opening a PR, make sure these checks pass:

```bash
npm run typecheck && npm run lint && npm run format:check && npm run i18n:check && npm test && npm run build
```

`npm test` covers domain tests, plugin security/docs tests, the bundled self-hosted recovery flow and a workerd HTTP test against a fresh D1 database (MCP, assistant streaming, draft confirmation and replay using a scripted local model).

For assistant, subscription-editor or batch payment-method changes, `npm run test:e2e` drives isolated Vite and Worker servers through `ego-browser`. For MCP release verification, `node --experimental-strip-types scripts/mcp-release-check.mjs` tests JSON-RPC schemas, scopes, previews and carpool flows on a fresh temporary database (add `--deepseek` with `DEEPSEEK_API_KEY` in the environment for optional live model checks).

## Detail layout stress captures

Run `node scripts/detail-shots.mjs --out /tmp/calends-detail-shots` to seed a fictional, date-relative backup into an isolated temporary Worker/Vite pair (ports 8790/5180, never touching `.dev.vars`, `CALENDS_LOCAL` or `.wrangler/state`) and capture subscription details across desktop (1440px) and mobile (390px) viewports with `ego-browser`. Pass `--cases 4,15` to target specific fixture groups defined in `scripts/detail-fixtures.ts`, or `--keep` to inspect the running instance at `http://127.0.0.1:5180/list` (stop the process groups recorded in `keep.json` before deleting the temporary directory).

The output directory contains `index.html`, stitched desktop/narrow PNG captures, `measurements.json` geometry metrics and candidate clipping flags for human visual review.

## Guidelines

- **Domain logic lives in `shared/`** and runs in both browser and Worker (no DOM or Node APIs). Add unit tests in `shared/*.test.ts` for billing, phase or metric changes.
- **Every user-visible string goes through `t()`** (`shared/i18n.ts`). Never call `t()` at module top level. Add new keys to `en` and `zh-CN` and update the remaining translated locales (`npm run i18n:check` reports any gaps).
- **Stored data is forever.** Keep older records working; schema changes belong in new files under `worker/migrations/` (plugin tables: `worker/plugins/migrations/`); backups (`worker/backup.ts`) must round-trip new fields.
- **Privacy**: anything that could identify a person or account stays out of `/public` via `shared/mask.ts`.
- Reuse existing UI primitives (`app/src/components/ui.tsx`, `Picker.tsx`) and check mobile (390px), desktop, light and dark themes.

## Service catalogue

Name suggestions come from optional pack files in `app/src/catalog/` (MCP reads the same packs via generated `worker/ai/service-packs.gen.ts` during `npm run build`). Only add services that App Store search (`https://itunes.apple.com/search?term=<name>&entity=software&country=cn` and `us`) does not cover well, such as web-only subscriptions, AI products, domains, developer accounts, or services needing preset renewal rules.

Icons must be local files under `app/public/` (`public/brands/` for new ones, recording source and license in `SOURCE.txt`). Because most email clients drop SVGs, run `node scripts/email-icons.mjs` after adding or replacing SVGs under `ai/`, `brands/`, or `-rect.svg` under `banks/` to regenerate the PNG copies in `app/public/mail/` (a test fails when any PNG is missing).

## Translations

Messages live in `shared/locales/<locale>/<namespace>.json` as nested JSON preserving `{placeholders}` and CLDR plural categories (`one`/`other`, plus `few`/`many` for Russian; `other` only for Chinese, Japanese, Korean, Indonesian and Vietnamese).

To add a language: copy `shared/locales/en`, translate, register it in `LOCALES` (`shared/i18n.ts`), add `app/src/locales/<code>.ts`, and run `npm run i18n`.

## Screenshots

README screenshots live in `docs/screenshots/` (English and Simplified Chinese overview and timeline). Capture from an isolated local database with fictional data, default app logo (`app/public/icons/logo.svg`), light theme, identical viewports for both languages and no open dialogs or tooltips.
