# Monthly budget card

Tier 2 card plugin. `main.js` runs in the sandbox Worker and returns `CardSpec` objects:

- `budget` (overview): monthly cost against the `budget` value in the plugin settings.
- `tracked` (public page): number of subscriptions on the public page, computed from the masked public projection only.

After editing `main.js`, update its SHA-256 in `manifest.assets` and the copy under `assets` in `bundle.json`.
