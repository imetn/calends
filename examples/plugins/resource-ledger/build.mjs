// Rebuilds bundle.json from its manifest and the asset files next to it: node build.mjs
// Every asset listed in manifest.assets is read as UTF-8, hashed with SHA-256 and embedded under "assets".
// Run `npm run format` first so the embedded copies match the formatted files on disk byte for byte;
// the output goes through the repository Prettier config, so `npm run format:check` passes without another pass.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';

const dir = new URL('./', import.meta.url);
const bundle = JSON.parse(readFileSync(new URL('bundle.json', dir), 'utf8'));
const assets = {};
for (const path of Object.keys(bundle.manifest.assets ?? {})) {
  const text = readFileSync(new URL(path, dir), 'utf8');
  bundle.manifest.assets[path] = createHash('sha256').update(text).digest('hex');
  assets[path] = text;
}
const out = fileURLToPath(new URL('bundle.json', dir));
const json = JSON.stringify({ manifest: bundle.manifest, assets }, null, 2);
writeFileSync(out, await format(json, { ...(await resolveConfig(out)), filepath: out }));
console.log(`bundle.json: ${Object.keys(assets).length} asset(s), ${Buffer.byteLength(JSON.stringify(assets))} bytes`);
