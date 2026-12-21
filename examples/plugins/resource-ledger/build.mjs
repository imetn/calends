// Rebuilds bundle.json from its manifest and the asset files next to it: node build.mjs
// Every asset listed in manifest.assets is read as UTF-8, hashed with SHA-256 and embedded under "assets".
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
const bundle = JSON.parse(readFileSync(new URL('bundle.json', dir), 'utf8'));
const assets = {};
for (const path of Object.keys(bundle.manifest.assets ?? {})) {
  const text = readFileSync(new URL(path, dir), 'utf8');
  bundle.manifest.assets[path] = createHash('sha256').update(text).digest('hex');
  assets[path] = text;
}
writeFileSync(new URL('bundle.json', dir), `${JSON.stringify({ manifest: bundle.manifest, assets }, null, 2)}\n`);
console.log(`bundle.json: ${Object.keys(assets).length} asset(s), ${Buffer.byteLength(JSON.stringify(assets))} bytes`);
