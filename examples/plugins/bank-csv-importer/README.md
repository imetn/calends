# Bank CSV importer

Tier 3 `importer.parser`. Calends sends the uploaded CSV text to your HTTPS endpoint and shows the returned rows in its own import preview; nothing is written until you confirm there.

`server.mjs` is a reference handler: it verifies the HMAC signature (with replay protection) and maps `date,description,amount,currency` lines to import rows. Deploy it behind HTTPS, replace `importer.example.com` in `bundle.json` with your host, then enter the same signing secret in the plugin settings.
