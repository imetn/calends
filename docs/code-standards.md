# Code standards

[Architecture](../ARCHITECTURE.md) | [Contributing](../CONTRIBUTING.md) | [Agent instructions](../AGENTS.md)

Practical conventions shared by human and AI contributors.

## Scope and behavior

- Keep changes focused on the task. Trace the full path from input and validation through calculation, persistence and presentation across sibling callers (editor, detail view, reports, wallet runway, calendar/ICS, `/public` and MCP).
- Preserve explicit user settings across defaults and migrations. Optimistic UI updates follow `app/src/store.ts` so failed writes roll back cleanly without clobbering concurrent successes.
- Distinguish missing FX rates, failed reads and invalid backups from `0` or empty state. Never turn a failed read into a destructive replacement.

## Data and privacy

- Keep financial rules in `shared/` with one implementation shared by browser and Worker. Retain original amounts, currencies, phase boundaries and payment records rather than rewriting history for display.
- Add schema changes as expand-only SQL files under `worker/migrations/` (or lazy plugin tables under `worker/plugins/migrations/`). Keep older JSON records and backups loadable.
- Enforce public and plugin privacy at the server boundary (`shared/mask.ts`, `shared/plugin-mask.ts`), including nested phases, payment methods, settings and identifying text.
- Preserve auth checks, MCP token scopes and `dry_run` semantics. Tool previews must never persist mutations; the built-in assistant commits drafts only through `/api/assistant/apply`.
- Use fictional data in isolated temporary storage for tests, screenshots and logs. See [SECURITY.md](../SECURITY.md) for vulnerability reporting.

## UI and translations

- Static view stylesheets that override `styles.css` at equal specificity must load after it and be listed in `APP_STYLES` ([app/vite.config.ts](../app/vite.config.ts)); `scripts/style-order.test.mjs` verifies the order.
- Keep app components/styles (`app/src/components/`, `app/src/views/`) separate from the public bundle (`app/src/public/`) so styles do not leak between them.
- Reuse `CardTitle`, `IconButton`, `MetricCards` (`ui.tsx`), `.sheet-actions` (secondary before primary, right-aligned) and shared alignment classes. Keep icon hit areas at least 32px (40px on narrow/coarse-pointer screens) with accessible names and keyboard focus; shrinking text needs `min-width: 0`, and amounts stay right-aligned with tabular numerals.
- Adjacent controls in one row share a height tier from `app/src/control-sizes.css`: `--ctl-h-sm` (28px) for compact filter chips, `--ctl-h-md` (32px) for toolbars, card actions, forms and dialog actions, and `--ctl-h-lg` (40px) for prominent actions. At 860px and below or on coarse pointers, all tiers resolve to 40px.
- Never use browser `alert`, `confirm` or `prompt` (enforced by lint `no-alert`); use `await ask(message)` from `app/src/components/overlays.tsx`.
- Route user-visible strings through `t()` (never at module top level). Keep `en` and `zh-CN` as source strings with intact `{placeholders}` and update the other translated locales.
- Verify UI changes in English and Simplified Chinese, desktop and 390px mobile widths, and light and dark themes, covering relevant empty, loading, error and missing-FX states.

## Tests

- Test observable behavior with realistic serialized inputs, missing optional fields and explicit dates/time zones. Do not rely on live FX endpoints, notification webhooks or AI providers in automated tests.
- For bug fixes, add a regression test that fails before the fix and passes after.
- Stop any test server started by your task and keep test storage separate from development or live ledgers.

## Verification

Pick checks matching what changed:

| Change                            | Recommended verification                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Documentation                     | Formatting, local relative links, anchors and agreement with source.                                     |
| Billing, phases, FX or people     | Relevant `shared/*.test.ts`, `npm run typecheck`, boundary dates and missing-FX cases.                   |
| UI behavior or styles             | Typecheck, lint, plus browser interaction checks (EN/zh-CN, desktop/390px, light/dark).                  |
| API, auth, MCP, masking or backup | Worker-path requests on isolated storage covering permissions, errors and compatibility.                 |
| Docker or deployment              | Config validation, image build, start/health/persistence checks and artifact inspection when publishing. |

Before a code PR is ready, run:

```bash
npm run typecheck && npm run lint && npm run format:check && npm run i18n:check && npm test && npm run build
```

Note that `npm test` runs Node's test runner over `shared/*.test.ts` and `scripts/*.test.mjs` (including the bundled workerd integration test), but does not replace browser checks for UI work.
