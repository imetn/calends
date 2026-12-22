# Carpool Bundles

Official Tier 2 plugin. It bundles several shared plans I organize into one priced package, splits the package price across the underlying subscriptions, and records members and payments back on each subscription through host-confirmed proposals. It sends no network requests (`egress: []`).

## Contributions

- `bundles` surface in the `family.mode` slot (Shared page: `Plans | Bundles | People`): bundle cards with a compact cost-pool timeline, a by-member view and archived bundles.
- Sheets: `detail` (totals, members and plans on a timeline, recent payments), `edit` (create, edit, replace a plan, archive), `member` (add a member) and `collect` (one payment split over the covered plans, then attach a screenshot).
- `subscription` and `person` blocks in the matching detail views, mounted only when a record refers to that object (`when.refs`).
- Leaving, waiving and deleting a payment open the built-in member dialog through `openCore`.
- `summary` card in the `overview` slot. `main.js` cannot read plugin records, so it aggregates every shared plan I organize from `share:summary`, `share:collections`, `subscriptions:summary`, `fx:rates` and `overview:summary`. A missing exchange rate or an amount the host could not compute is shown as such and never counted as 0.
- Two record collections, both `mcpReadable`:
  - `bundles`: `name`, `status`, `subscriptionIds`, `seats`, `currency`, `billEvery`, `defaultFee`, `splitMode`, optional `manualSplits` and `services` (service slot history; replacing the subscription of a slot closes the old binding with `until` and opens a new one).
  - `memberships`: `bundleId`, `personKey`, optional `personId`, `name`, `coveredSubIds`, `fee`, `currency`, `billEvery`, `splitMode`, `splits`, `links` (the member ID in each subscription) and `status` (`pending`, `active`, `left`). `pending` is written before the proposal that adds the member; it becomes `active` once confirmed, is deleted when cancelled, and otherwise waits for a manual check that matches the same person on the covered plans.
  - Per-subscription amounts are arrays of `{ subscriptionId, amount }` rather than maps keyed by subscription ID, so every property name stays a valid MCP field name.
- Three [tools for AI clients](../../../docs/plugins.md#tools-for-ai-clients), off until the user allows them: `create-bundle`, `add-member` (also joins the shared plan of every covered subscription, or links the person if they are already on it) and `update-bundle`. They write the same records as the sheets. Replacing a subscription in a bundle, collecting payments and removing members stay in the app.

## Rebuilding

After editing `main.js`, `strings/` or `icon.svg`, run `npm run format` and then `node examples/plugins/carpool-bundle/build.mjs`. It rewrites the SHA-256 values in `manifest.assets` and the copies under `assets` in `bundle.json`; the test suite compares both with the files on disk.
