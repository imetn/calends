# Notes for coding agents

Calends is a single-owner subscription ledger. Application pages live at `/` behind owner login; the optional read-only public page lives at `/public`. One TypeScript codebase powers both the React UI and the Worker backend, with `shared/` running identically in browsers and Workers, and the same Worker deployed on Cloudflare (Workers, D1, R2) or Docker/Node (`node:sqlite`, `/data/files`).

## Core invariants

- Put billing, phases, exchange rates, carpool calculations, wallet runway and financial metrics in `shared/`. Keep `shared/` free of DOM, Worker and Node-only imports (checked by `scripts/plugin-boundary.test.mjs`).
- Preserve historical prices, currencies, phase boundaries and recorded payments. Missing FX rates or failed reads must surface as `null` or `incomplete` rather than becoming `0`, an empty ledger or a destructive overwrite.
- Public and plugin privacy are server contracts. Public responses must pass through `maskForPublic` (`shared/mask.ts`) and plugin projections through `maskForPlugin` (`shared/plugin-mask.ts`); hiding fields in the UI is not enough.
- Preserve `/mcp` token scopes and `dry_run` preview behavior. The in-app assistant shares the same tool catalogue, always previews writes via `dry_run`, and commits only after explicit owner confirmation via `/api/assistant/apply`.
- Database schema changes are expand-only SQL files in `worker/migrations/` (or lazy plugin tables in `worker/plugins/migrations/`). Keep backup round-tripping and `shared/sync-projection.ts` compatible so older mobile apps syncing over `/api/sync/v1` never lose newer fields.
- Use isolated temporary storage and fictional fixtures for tests, screenshots and demos. Preserve personal files under `local/`; never stage credentials, `.dev.vars`, database files or real backups.

## References

- [ARCHITECTURE.md](ARCHITECTURE.md) explains subsystem boundaries, runtime paths and design rationale.
- [docs/code-standards.md](docs/code-standards.md) covers practical conventions for shared logic, UI, translations and verification.
- [CONTRIBUTING.md](CONTRIBUTING.md) covers local development, stress captures, service catalogue icons and PR checks.

## Verification

Run checks proportional to the change. Before opening a PR or finalizing code changes, run:

```bash
npm run typecheck && npm run lint && npm run format:check && npm run i18n:check && npm test && npm run build
```

Commit, push, deploy or publish only within the scope requested by the user.
