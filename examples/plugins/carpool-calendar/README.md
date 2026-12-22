# Collection Calendar

Official Tier 2 plugin. It adds a `Calendar` surface next to Cards and List on the Shared page (`family.view` slot). It shows a month of receipts and dues in original or base currency, totals for the month, the entries of a chosen day or the whole month, and records a payment or attaches its screenshot through the host. It has no card and sends no network requests (`egress: []`).

## Rebuilding

After editing `main.js`, `strings/` or `icon.svg`, run `npm run format` and then `node examples/plugins/carpool-calendar/build.mjs`. It rewrites the SHA-256 values in `manifest.assets` and the copies under `assets` in `bundle.json`.
