# Collection Calendar

Official Tier 2 plugin. It adds a `Calendar` surface next to Cards and List on the Shared page (`family.view` slot). The surface is a placeholder that shows one sentence and no data. It has no card and sends no network requests (`egress: []`).

## Rebuilding

After editing `main.js`, `strings/` or `icon.svg`, run `npm run format` and then `node examples/plugins/carpool-calendar/build.mjs`. It rewrites the SHA-256 values in `manifest.assets` and the copies under `assets` in `bundle.json`.
