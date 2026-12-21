# @calends/plugin-sdk

Types and helpers for Calends plugins (plugin API `^1.0`). The host re-validates everything you ship, so these helpers only save typing.

```ts
import { defineCard, defineManifest, verifyCalendsSignature } from '@calends/plugin-sdk';
```

## Tiers

| Tier | What it can ship                                                                                | Runs where                                           |
| ---- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 1    | Themes, locale packs, service catalogs, declarative webhooks                                    | Host only, no plugin code                            |
| 2    | `CardSpec` cards, editor sections, `nav.page` pages, `row.action`, `palette.command`, proposals | Sandboxed iframe or Worker with `connect-src 'none'` |
| 3    | `remote.fxProvider`, `notifyChannel`, `backupStore`, `importerParser`, `outbox`                 | Your HTTPS server, called by the host                |

## Bundles

A bundle is `{ "manifest": {...}, "assets": { "main.js": "<source>" } }`. Every asset path must be listed in `manifest.assets` with the SHA-256 of its exact content. Bundles may not carry `secrets`, preset webhook fields or host settings such as `outboxEnabled`.

## Cards (Tier 2)

```js
calends.card('budget', (input) => ({ template: 'number', title: 'Monthly budget', value: input.data.overview.monthly ?? 0 }));
```

The Worker has 500 ms, no DOM and no network. Output over 32 KiB, deeper than 8 levels or with more than 20 rows is rejected.

## Pages (Tier 2)

Declare `contributes.pages: [{ id, title, entry }]` with an `.html` or `.js` entry listed in `assets`. Inside the page, `window.calends` (`PluginBridge`) offers `getContext()`, `getData()`, `kvGet()`, `kvSet()` and `propose(action, args)`. Proposals open a host confirmation sheet that shows only the host's own dry run diff. Allowed actions: `create_subscription`, `update_subscription`, `record_payment`, `record_receivable` (no deletes). At most 20 proposals per hour, each valid for 10 minutes.

A page that reads ledger data is shown to the user as high risk: a visible page can navigate itself and carry data away.

## Tier 3 remote protocol

The host sends `POST` with a canonical JSON body `{"type":"<hook>","data":{...}}` and these headers:

- `X-Calends-Plugin-Id`
- `X-Calends-Timestamp` (epoch seconds)
- `X-Calends-Nonce` (random hex)
- `X-Calends-Signature`: `sha256=` + hex HMAC-SHA256 of `timestamp + "." + nonce + "." + body`, keyed with the signing secret the user typed into the plugin settings

Verify with `verifyCalendsSignature(secret, request.headers, rawBody)` and remember nonces for 5 minutes. Request and response shapes are in `Tier3Protocol`. FX rates more than 15% away from the host reference are dropped and an existing day is never overwritten. Backup stores only ever receive encrypted backups. Importers return rows that the user reviews in the native import sheet.
