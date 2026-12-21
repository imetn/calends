# Resource Ledger

Tier 2 reference plugin for `plugin_records`: a standalone page that tracks shared plans, servers or other resources ("packages") and their cost and income entries next to your Calends subscriptions. It is not part of the built-in catalog; install `bundle.json` with **Settings → Plugins → Install from file** on a test instance.

Guide: [docs/plugins.md](../../../docs/plugins.md) | [docs/plugins.zh-CN.md](../../../docs/plugins.zh-CN.md)

## What it shows

- Two collections declared in the manifest: `packages` (indexes `status`, `monthlyBudget`; `subscriptionIds` declared as subscription references) and `entries` (indexes `packageId`, `kind`, `date`). Both are `mcpReadable`.
- Reads subscriptions, people and FX through `calends.getData()` with an empty state when there is nothing yet.
- Create and edit with row-level CAS (`expectedVersion: 0` for new rows, the current version for edits), delete a package and its entries in one atomic `records.batch`, hard-delete entries to free quota.
- **Seed fictional demo data** writes 2 packages and 4 entries in one batch. Running it twice fails with `409` instead of duplicating rows.
- A badge for `danglingRefs` when a package points to a subscription that no longer exists (the demo links a fictional missing ID on purpose).
- Linked subscription buttons call `calends.ui.navigate({ subscriptionId })`, feedback uses `calends.ui.toast`, and **Propose subscription** opens the host confirmation sheet through `calends.propose('create_subscription', ...)`.
- Amounts are kept per currency. An entry without an amount is shown as unknown and counted separately, never as 0.
- Styled only with the synced theme tokens, re-rendered on `calends:theme`, and resized with a `ResizeObserver` on the content element.

## Permissions

| Capability              | Why                                                        |
| ----------------------- | ---------------------------------------------------------- |
| `subscriptions:summary` | Link packages to subscriptions, `danglingRefs`, navigation |
| `people:summary`        | Attribute entries to a member                              |
| `fx:rates`              | Default currency for new packages                          |
| `plugin:records`        | Store packages and entries                                 |
| `proposal:write`        | Propose a core subscription                                |

The permission card marks it high risk because it is executable code with a page, reads member names, can propose ledger changes and lets AI clients read its records once you allow it.

## Rebuilding

After editing `page.html` or the manifest in `bundle.json`, run `node build.mjs`. It recomputes the SHA-256 in `manifest.assets` and embeds the file under `assets`. `scripts/plugin-security.test.mjs` installs this bundle on a fresh database without R2 and exercises the batch, queries, `danglingRefs` and the MCP read tools.
