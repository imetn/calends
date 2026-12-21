# @calends/plugin-sdk

Types and helpers for Calends plugins (plugin API `^1.0`), with zero runtime dependencies. The host re-validates everything you ship, so these helpers only save typing and catch mistakes early.

Full guide: [English](../../docs/plugins.md) | [简体中文](../../docs/plugins.zh-CN.md)

```sh
npm install --save-dev @calends/plugin-sdk
```

```ts
import { bridge, compareSemver, defineCard, defineManifest, isStrictSemver, verifyCalendsSignature } from '@calends/plugin-sdk';
```

## What is in it

| Export                                                                                                                                          | Use                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `defineManifest(manifest)`                                                                                                                      | Typed identity helper for `bundle.json` manifests, including `collections` |
| `defineCard(id, fn)`                                                                                                                            | Registers a Tier 2 card inside the sandbox Worker                          |
| `bridge()`                                                                                                                                      | Typed `window.calends` inside a `nav.page`, plus `onThemeChange(cb)`       |
| `verifyCalendsSignature(secret, headers, body)`                                                                                                 | Checks Tier 3 request signatures on your server                            |
| `compareSemver(a, b)`, `isStrictSemver(v)`                                                                                                      | The exact strict SemVer 2.0.0 rules the host uses for `manifest.version`   |
| `DATA_SCOPES`, `WRITE_SCOPES`, `PLUGIN_CONTEXTS`, `PAGE_THEME_TOKENS`, `PAGE_ICONS`, `EXTENSION_POINTS`, `PROPOSAL_ACTIONS`, `HOST_CONFIG_KEYS` | Vocabulary constants, kept identical to the host by a repository test      |
| `PluginCollectionDecl`, `PluginRecord`, `RecordQueryFilter`, `RecordQueryResult`, `RecordBatchOp`, `RecordBatchResult`                          | Plugin records                                                             |
| `PageContext`, `PageThemeTokens`, `PageThemeEvent`, `ToastTone`, `NavigateTarget`, `PluginProjection`                                           | Page bridge and data projections                                           |
| `Tier3Protocol`                                                                                                                                 | Request and response bodies of the remote hooks                            |

## Tiers

| Tier | What it can ship                                                                                                      | Runs where                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 1    | Themes, locale packs, service catalogs, declarative webhooks                                                          | Host only, no plugin code                            |
| 2    | `CardSpec` cards, editor sections, `nav.page` pages with `plugin_records`, `row.action`, `palette.command`, proposals | Sandboxed iframe or Worker with `connect-src 'none'` |
| 3    | `remote.fxProvider`, `notifyChannel`, `backupStore`, `importerParser`, `outbox`                                       | Your HTTPS server, called by the host                |

## Pages

```ts
import { bridge, type PluginRecord } from '@calends/plugin-sdk';

const calends = bridge();
const { today } = await calends.getContext();
const { records } = await calends.records.query<{ name: string }>('packages', { idx1: 'active', limit: 50 });
await calends.records.batch([{ op: 'put', collection: 'packages', recordId: 'p1', data: { name: 'Plan', status: 'active' }, expectedVersion: 0 }]);
calends.onThemeChange(({ theme }) => (document.documentElement.dataset.theme = theme));
await calends.ui.resize(document.getElementById('app')!.getBoundingClientRect().height);
```

Pages have no network access (`connect-src 'none'`) and no persistent browser storage. Store data with `kv` (`plugin:kv`) or `records` (`plugin:records`). Changes to the core ledger go through `propose(action, args)`, which the user confirms in a host sheet.

## Cards

```js
calends.card('budget', (input) => ({ template: 'number', title: 'Monthly budget', value: input.data.overview?.monthly ?? 0 }));
```

The Worker has 500 ms, no DOM and no network. Output over 32 KiB, deeper than 8 levels or with more than 20 rows is rejected. `overview.monthly` is `null` when an exchange rate is missing; show it as unknown in real plugins.

## Tier 3 remote protocol

The host sends `POST` with a canonical JSON body `{"type":"<hook>","data":{...}}` and these headers:

- `X-Calends-Plugin-Id`
- `X-Calends-Timestamp` (epoch seconds)
- `X-Calends-Nonce` (random hex)
- `X-Calends-Signature`: `sha256=` + hex HMAC-SHA256 of `timestamp + "." + nonce + "." + body`, keyed with the signing secret the user typed into the plugin settings

Verify with `verifyCalendsSignature(secret, request.headers, rawBody)` and remember nonces for 5 minutes. Request and response shapes are in `Tier3Protocol`.

## Compatibility

The SDK follows the host plugin API: `1.x` of this package matches hosts that accept `api: "^1.0"`. Stable extension points (`theme`, `locale`, `catalog`, `notify.webhook`) stay compatible across `1.x`; experimental ones may change in a minor release. See [the compatibility policy](../../docs/plugins.md#stable-and-experimental-extension-points).

## Building this package

```sh
npm run build   # tsc -> dist/index.js and dist/index.d.ts
```

`prepublishOnly` runs the build. The source is `index.ts`; it has no imports.
