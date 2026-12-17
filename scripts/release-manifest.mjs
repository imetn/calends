#!/usr/bin/env node
// 生成、签名与验证 Calends 发布清单（release-manifest.json + Ed25519 签名）。
// 用法：
//   node scripts/release-manifest.mjs keygen [--out release-signing.key.pem]
//   node scripts/release-manifest.mjs generate --tarball build/release/calends-1.91.0.tar.gz --version 1.91.0 --out build/release/release-manifest.json
//   node scripts/release-manifest.mjs sign --manifest build/release/release-manifest.json --out build/release/release-manifest.json.sig [--key-file ... | --key-env RELEASE_SIGNING_KEY]
//   node scripts/release-manifest.mjs verify --manifest build/release/release-manifest.json --sig build/release/release-manifest.json.sig [--public-key-file ...]
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RELEASE_PUBLIC_KEY_PEM } from '../shared/release-key.ts';
import { parseCfReleaseManifest } from '../shared/cf-update.ts';
import { isStrictReleaseVersion, parseReleaseManifest } from '../shared/update.ts';

export function generateManifest({
  tarballPath,
  version,
  nodeMin = '24.0.0',
  minRollbackVersion,
  manualUpgradeRequired = false,
  manualReason,
  publishedAt = new Date().toISOString(),
}) {
  if (!isStrictReleaseVersion(version)) throw new Error(`Invalid version: ${version}`);
  if (!isStrictReleaseVersion(nodeMin)) throw new Error(`Invalid node.min version: ${nodeMin}`);
  const bytes = readFileSync(tarballPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = basename(tarballPath);
  const manifest = {
    schema: 1,
    version,
    publishedAt,
    tarball: {
      file,
      sha256,
      size: statSync(tarballPath).size,
    },
    node: { min: nodeMin },
    ...(minRollbackVersion ? { minRollbackVersion } : {}),
    ...(manualUpgradeRequired ? { manualUpgradeRequired: true } : {}),
    ...(manualReason ? { manualReason } : {}),
  };
  const checked = parseReleaseManifest(manifest);
  if (!checked) throw new Error(`Generated manifest failed validation (expected tarball calends-${version}.tar.gz, got ${file})`);
  return checked;
}

export function signManifestBytes(manifestBytes, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  const sig = cryptoSign(null, Buffer.from(manifestBytes), key);
  return `${sig.toString('base64')}\n`;
}

export function verifyManifestBytes(manifestBytes, signatureText, publicKeyPem = RELEASE_PUBLIC_KEY_PEM) {
  const trimmedKey = String(publicKeyPem || '').trim();
  if (!trimmedKey) return { ok: false, reason: 'public_key_unconfigured' };
  const sigText = String(signatureText || '').trim();
  if (!sigText || !/^[A-Za-z0-9+/=]+$/.test(sigText)) return { ok: false, reason: 'signature_malformed' };
  const sig = Buffer.from(sigText, 'base64');
  if (sig.length !== 64) return { ok: false, reason: 'signature_length' };
  try {
    const key = createPublicKey(trimmedKey);
    const valid = cryptoVerify(null, Buffer.from(manifestBytes), key, sig);
    return valid ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
  } catch {
    return { ok: false, reason: 'public_key_invalid' };
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      opts[key] = next;
      i++;
    } else {
      opts[key] = true;
    }
  }
  return opts;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const opts = parseArgs(rest);

  if (cmd === 'keygen') {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    if (typeof opts.out === 'string') {
      writeFileSync(opts.out, privateKey, { mode: 0o600 });
      console.error(`Private key written to ${opts.out} (mode 0600). Keep it secret and upload to GitHub Actions Secret RELEASE_SIGNING_KEY.`);
    } else {
      console.log('# Private key (store in GitHub Actions Secret RELEASE_SIGNING_KEY, never commit):');
      console.log(privateKey.trim());
      console.log('');
    }
    console.log('# Public key (paste into shared/release-key.ts as RELEASE_PUBLIC_KEY_PEM):');
    console.log(publicKey.trim());
    return;
  }

  if (cmd === 'generate') {
    const manifest = generateManifest({
      tarballPath: String(opts.tarball || ''),
      version: String(opts.version || '').replace(/^v/, ''),
      nodeMin: typeof opts['node-min'] === 'string' ? opts['node-min'] : '24.0.0',
      minRollbackVersion: typeof opts['min-rollback'] === 'string' ? opts['min-rollback'] : undefined,
      manualUpgradeRequired: Boolean(opts['manual-required']),
      manualReason: typeof opts['manual-reason'] === 'string' ? opts['manual-reason'] : undefined,
    });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (typeof opts.out === 'string') writeFileSync(opts.out, text);
    else process.stdout.write(text);
    return;
  }

  if (cmd === 'sign') {
    const manifestPath = String(opts.manifest || '');
    const outPath = String(opts.out || `${manifestPath}.sig`);
    let priv = '';
    if (typeof opts['key-file'] === 'string') priv = readFileSync(opts['key-file'], 'utf8');
    else priv = process.env[typeof opts['key-env'] === 'string' ? opts['key-env'] : 'RELEASE_SIGNING_KEY'] || '';
    if (!priv.trim()) {
      console.error('Missing private key: set RELEASE_SIGNING_KEY or pass --key-file');
      process.exit(1);
    }
    const bytes = readFileSync(manifestPath);
    const jsonObj = JSON.parse(bytes.toString('utf8'));
    if (!parseReleaseManifest(jsonObj) && !parseCfReleaseManifest(jsonObj)) {
      console.error('Manifest failed schema validation');
      process.exit(1);
    }
    const sig = signManifestBytes(bytes, priv);
    writeFileSync(outPath, sig);
    console.log(outPath);
    return;
  }

  if (cmd === 'verify') {
    const manifestPath = String(opts.manifest || '');
    const sigPath = String(opts.sig || `${manifestPath}.sig`);
    const pub = typeof opts['public-key-file'] === 'string' ? readFileSync(opts['public-key-file'], 'utf8') : RELEASE_PUBLIC_KEY_PEM;
    const bytes = readFileSync(manifestPath);
    const jsonObj = JSON.parse(bytes.toString('utf8'));
    const parsed = parseReleaseManifest(jsonObj) ?? parseCfReleaseManifest(jsonObj);
    if (!parsed) {
      console.error('Manifest failed schema validation');
      process.exit(1);
    }
    const sig = readFileSync(sigPath, 'utf8');
    const res = verifyManifestBytes(bytes, sig, pub);
    if (!res.ok) {
      console.error(`Signature verification failed: ${res.reason}`);
      process.exit(1);
    }
    const artifact = 'tarball' in parsed ? parsed.tarball.file : parsed.worker.file;
    console.log(`verified ${parsed.version} (${artifact})`);
    return;
  }

  console.error('Usage: release-manifest.mjs <keygen|generate|sign|verify> [options]');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
