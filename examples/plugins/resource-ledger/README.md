# Resource Ledger

Tier 2 reference plugin for `plugin_records`: a `nav.page` surface for tracking shared plans, servers or other resources ("packages") and their cost and income entries next to your Calends subscriptions. It is not part of the built-in catalog; install `bundle.json` with **Settings → Plugins → Install from file** on a test instance.

Guide: [docs/plugins.md](../../../docs/plugins.md) | [docs/plugins.zh-CN.md](../../../docs/plugins.zh-CN.md)

## What it ships

- Two collections declared in the manifest: `packages` (indexes `status`, `monthlyBudget`; `subscriptionIds` declared as subscription references) and `entries` (indexes `packageId`, `kind`, `date`). Both are `mcpReadable`.
- The `ledger` page lists packages with their net per currency and entries (entries without an amount are counted, never treated as zero), and can propose a subscription from a monthly budget.
- `package` and `entry` sheets create, edit and add; the empty page offers fictional demo data.

## Permissions

| Capability              | Why                                                        |
| ----------------------- | ---------------------------------------------------------- |
| `subscriptions:summary` | Link packages to subscriptions, `danglingRefs`, navigation |
| `people:summary`        | Attribute entries to a member                              |
| `fx:rates`              | Default currency for new packages                          |
| `plugin:records`        | Store packages and entries                                 |
| `proposal:write`        | Propose a core subscription                                |

The permission card marks it high risk because it is executable code that reads data, reads member names, can propose ledger changes and lets AI clients read its records once you allow it.

## Rebuilding

After editing `main.js`, `strings/` or the manifest in `bundle.json`, run `node build.mjs`. It recomputes the SHA-256 in `manifest.assets` and embeds the file under `assets`. `scripts/plugin-security.test.mjs` installs this bundle on a fresh database without R2 and exercises the batch, queries, `danglingRefs` and the MCP read tools.
