# Component Gallery

An example that draws every node of the native plugin UI with made-up content: a page, a sheet with every field type, a deliberately failing sheet, and a block at the end of subscription and person details. It reads subscription and people ids so the entity nodes have something to point at, and writes nothing. It is not part of the official catalog.

Install `bundle.json` from Settings, Plugins. After editing, run `npm run format`, then `node build.mjs`.

The page has three tabs: Components (every node), Basics (the tones, type sizes, spacing, radii and icons the host draws with) and States (hover, disabled, loading, errors, long text). The `broken` sheet throws on load on purpose, to show the host's retry screen and the console record with the plugin and surface ids.
