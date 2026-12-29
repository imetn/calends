import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { LOCALES, TRANSLATED_LOCALES, fallbackChain, isLocale, locale, matchLocale, t } from './i18n.ts';

const LOCALE_DIR = new URL('./locales/', import.meta.url);
const REPO_ROOT = new URL('../', import.meta.url);

function loadLocaleLeafMap(dirName: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const dir = new URL(`${dirName}/`, LOCALE_DIR);
  const walk = (prefix: string, node: unknown) => {
    if (typeof node === 'string') {
      map.set(prefix, [node]);
      return;
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const entries = Object.entries(node as Record<string, unknown>);
    const pluralKeys = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
    if (entries.length && entries.every(([k, v]) => pluralKeys.has(k) && typeof v === 'string')) {
      map.set(
        prefix,
        entries.map(([, v]) => String(v)),
      );
      return;
    }
    for (const [k, v] of entries) walk(prefix ? `${prefix}.${k}` : k, v);
  };
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const ns = file.slice(0, -5);
    walk(ns, JSON.parse(readFileSync(new URL(file, dir), 'utf8')));
  }
  return map;
}

function placeholdersOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) out.add(m[1]);
  return out;
}

function listSourceFiles(relDir: string): string[] {
  const out: string[] = [];
  const abs = new URL(relDir, REPO_ROOT).pathname;
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'locales' || ent.name === 'dist' || ent.name === 'build') continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.includes('.test.')) out.push(full);
    }
  };
  walk(abs);
  return out;
}

function parseObjectKeys(arg: string): { keys: Set<string>; negativeCount: boolean; spread: boolean } | null {
  const trimmed = arg.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return { keys: new Set(), negativeCount: false, spread: false };
  const keys = new Set<string>();
  let spread = false;
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  let negativeCount = false;
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('...')) {
      spread = true;
      continue;
    }
    const colon = part.indexOf(':');
    if (colon >= 0) {
      const k = part
        .slice(0, colon)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      const v = part.slice(colon + 1).trim();
      if (/^[a-zA-Z0-9_]+$/.test(k)) keys.add(k);
      if (k === 'count' && /^-\s*\d/.test(v)) negativeCount = true;
    } else if (/^[a-zA-Z0-9_]+$/.test(part)) {
      keys.add(part);
    }
  }
  return { keys, negativeCount, spread };
}

function scanTranslateCalls(src: string): Array<{ keys: string[]; argText?: string; offset: number }> {
  const calls: Array<{ keys: string[]; argText?: string; offset: number }> = [];
  const re = /\b(?:t|tx)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const prev = m.index > 0 ? src[m.index - 1] : '';
    if (prev === '.' || /[a-zA-Z0-9_$]/.test(prev)) continue;
    const open = m.index + m[0].length;
    let depth = 1;
    let quote: string | null = null;
    let escaped = false;
    let commaAt = -1;
    let i = open;
    for (; i < src.length && depth > 0; i++) {
      const ch = src[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '(' || ch === '{' || ch === '[') depth++;
      else if (ch === ')' || ch === '}' || ch === ']') depth--;
      else if (ch === ',' && depth === 1 && commaAt < 0) commaAt = i;
    }
    if (depth !== 0) continue;
    const firstArg = src.slice(open, commaAt >= 0 ? commaAt : i - 1).trim();
    const restArg = commaAt >= 0 ? src.slice(commaAt + 1, i - 1).trim() : undefined;
    const staticMatch = firstArg.match(/^['"]([a-zA-Z0-9_.-]+)['"]$/);
    const ternaryMatch = firstArg.match(/\?\s*['"]([a-zA-Z0-9_.-]+)['"]\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]$/);
    const keys = staticMatch ? [staticMatch[1]] : ternaryMatch ? [ternaryMatch[1], ternaryMatch[2]] : [];
    if (!keys.length) continue;
    calls.push({ keys, argText: restArg, offset: m.index });
  }
  return calls;
}

test('English (Australia) follows English in the picker with the AU flag', () => {
  const codes = LOCALES.map((l) => l.code);
  assert.equal(codes.indexOf('en-AU'), codes.indexOf('en') + 1);
  assert.deepEqual(
    LOCALES.find((l) => l.code === 'en-AU'),
    { code: 'en-AU', name: 'English (Australia)', flag: 'au' },
  );
  assert.ok(isLocale('en-AU'));
  assert.ok(existsSync(new URL('../app/public/flags/au.png', import.meta.url)));
});

test('en-AU reuses English messages through the fallback chain instead of its own files', () => {
  assert.deepEqual(fallbackChain('en-AU'), ['en-AU', 'en']);
  assert.deepEqual(fallbackChain('zh-HK'), ['zh-HK', 'zh-TW', 'zh-CN', 'en']);
  assert.deepEqual(fallbackChain('en'), ['en']);
  assert.equal(existsSync(new URL('en-AU', LOCALE_DIR)), false);
  // 文案目录与「有自己文案」的语言一一对应；每种语言的回退链都能落到一份有文案的语言
  const dirs = readdirSync(LOCALE_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(TRANSLATED_LOCALES.map((l) => l.code).sort(), dirs);
  for (const { code } of LOCALES)
    assert.ok(
      fallbackChain(code).some((l) => dirs.includes(l)),
      code,
    );
});

test('browser and Accept-Language preferences pick en-AU only for Australian English', () => {
  assert.equal(matchLocale(['en-AU']), 'en-AU');
  assert.equal(matchLocale(['en-au', 'en']), 'en-AU');
  assert.equal(matchLocale('en-AU,en;q=0.9'.split(',')), 'en-AU');
  assert.equal(matchLocale(['en-US']), 'en');
  assert.equal(matchLocale(['en-GB']), 'en');
  assert.equal(matchLocale(['en']), 'en');
  assert.equal(matchLocale(['zh-HK']), 'zh-HK');
});

test('Worker requests in en-AU get English messages and keep the en-AU locale for formatting', async () => {
  // Worker 打包时 JSON 直接导入；Node 测试里把 JSON 当模块加载
  const hook = registerHooks({
    load(url, ctx, next) {
      if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
      return next(url, ctx);
    },
  });
  const { applyLocale, requestLocale, settingsLocale, withLocaleScope } = await import('../worker/i18n.ts');
  hook.deregister();
  const settings = { language: undefined, languageSeen: undefined };
  assert.equal(requestLocale(new Request('https://x.test', { headers: { 'x-locale': 'en-AU' } }), settings), 'en-AU');
  assert.equal(requestLocale(new Request('https://x.test', { headers: { 'accept-language': 'en-AU,en;q=0.8' } }), settings), 'en-AU');
  assert.equal(settingsLocale({ language: 'en-AU' }), 'en-AU');
  withLocaleScope(() => {
    applyLocale('en');
    const en = t('core.bill.m1');
    applyLocale('en-AU');
    assert.equal(locale(), 'en-AU');
    assert.notEqual(en, 'core.bill.m1');
    assert.equal(t('core.bill.m1'), en);
  });
});

test('all 14 locales keep matching placeholders and source calls provide every required placeholder', () => {
  const dirs = readdirSync(LOCALE_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.equal(dirs.length, 14);
  const maps = new Map(dirs.map((d) => [d, loadLocaleLeafMap(d)]));
  const base = maps.get('zh-CN')!;
  // Verified keys whose callers supply both numeric and formatted parameter aliases for locale grammar.
  const aliasKeys = new Set([
    'family.member.coverAuto.custom',
    'notify.daily.titleMore',
    'notify.monthly.title',
    'notify.monthly.subject',
    'overview.axis.yearMonth',
    'report.axis.year',
    'report.wf.title',
    'review.card.month',
  ]);
  const mismatches: string[] = [];
  for (const [loc, map] of maps) {
    if (loc === 'zh-CN') continue;
    for (const [key, texts] of map) {
      if (aliasKeys.has(key)) continue;
      const refTexts = base.get(key);
      if (!refTexts) continue;
      const refUnion = new Set<string>();
      for (const s of refTexts) for (const p of placeholdersOf(s)) refUnion.add(p);
      for (const s of texts) {
        const cur = placeholdersOf(s);
        const extra = [...cur].filter((p) => !refUnion.has(p));
        const missing = [...refUnion].filter((p) => !cur.has(p));
        if (extra.length) mismatches.push(`${loc} ${key}: extra {${extra.join(',')}}`);
        // Allow plural `one` forms to omit `{count}` when written naturally (e.g. "1 day").
        if (missing.length && texts.length === 1) mismatches.push(`${loc} ${key}: missing {${missing.join(',')}}`);
      }
    }
  }
  assert.deepEqual(mismatches, []);

  const callProblems: string[] = [];
  const files = ['app/src', 'shared', 'worker'].flatMap((d) => listSourceFiles(d));
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const call of scanTranslateCalls(src)) {
      const parsed = call.argText ? parseObjectKeys(call.argText) : { keys: new Set<string>(), negativeCount: false, spread: false };
      if (parsed?.negativeCount) callProblems.push(`${file}:${call.offset} negative count literal for ${call.keys.join('|')}`);
      if (!parsed || parsed.spread) continue;
      for (const key of call.keys) {
        const texts = base.get(key);
        if (!texts) continue;
        const needed = new Set<string>();
        for (const s of texts) for (const p of placeholdersOf(s)) needed.add(p);
        const missing = [...needed].filter((p) => !parsed.keys.has(p));
        if (missing.length) callProblems.push(`${file}@${call.offset} ${key}: missing {${missing.join(',')}}`);
      }
    }
  }
  assert.deepEqual(callProblems, []);
});
