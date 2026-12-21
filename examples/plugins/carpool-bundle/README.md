# Carpool Bundles

Official Tier 2 plugin. It bundles several shared plans I organize into one priced package, splits the package price across the underlying subscriptions, and records members and payments back on each subscription through host-confirmed proposals. It sends no network requests (`egress: []`).

## Contributions

- `bundles` view in the `family.mode` slot (Shared page: `Plans | Bundles | People`). `page.html` runs in the opaque-origin page sandbox, follows the host theme tokens and sizes itself with `ui.resize`.
- `summary` card in the `overview` slot. `main.js` cannot read plugin records, so it aggregates every shared plan I organize from `share:summary`, `share:collections`, `subscriptions:summary`, `fx:rates` and `overview:summary`. A missing exchange rate or an amount the host could not compute is shown as such and never counted as 0.
- Two record collections, both `mcpReadable`:
  - `bundles`: `name`, `status`, `subscriptionIds`, `seats`, `currency`, `billEvery`, `defaultFee`, `splitMode`, optional `manualSplits` and `services` (service slot history; replacing the subscription of a slot closes the old binding with `until` and opens a new one).
  - `memberships`: `bundleId`, `personKey`, optional `personId`, `name`, `coveredSubIds`, `fee`, `currency`, `billEvery`, `splitMode`, `splits`, `links` (the member ID in each subscription) and `status`.
  - Per-subscription amounts are arrays of `{ subscriptionId, amount }` rather than maps keyed by subscription ID, so every property name stays a valid MCP field name.

## Data flow

- Auto split weights each subscription by its monthly cost converted to the bundle currency. Amounts are split in cents and the rounding remainder goes to the largest weight, so the parts always add up to the bundle price. When a rate is missing the page says so and splits evenly until the rate is available.
- Adding a member builds one atomic proposal: `set_share` (owner) for subscriptions that are not shared yet, then `save_share_member` for each covered subscription. More than 8 steps is refused before submitting. After the user confirms on the host card, the membership is written with the returned member IDs.
- Bundled collection builds one `record_receivable` step per covered subscription (`count: 1`; in total mode the received amount is split by the member's per-subscription amounts). The confirmed results carry each new receipt ID, which `ui.attachReceiptFiles` binds to one uploaded image.

## Rebuilding

After editing `main.js`, `page.html` or `icon.svg`, run `npm run format` and then `node examples/plugins/carpool-bundle/build.mjs`. It rewrites the SHA-256 values in `manifest.assets` and the copies under `assets` in `bundle.json`; the test suite compares both with the files on disk.
