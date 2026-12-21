# FX provider adapter

Tier 3 `fx.provider`. Use Sync now in the plugin settings to fetch a day of rates (1 USD = rate). Calends drops any rate more than 15% away from its built-in reference, never overwrites a day that already has rates, and tags stored rows so Remove plugin rates can take them all back.

`server.mjs` is a reference handler with fixed sample rates. Deploy it behind HTTPS, replace `fx.example.com` in `bundle.json` with your host, then enter the same signing secret in the plugin settings.
