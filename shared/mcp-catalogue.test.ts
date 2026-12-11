import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { TOOLS } from '../worker/ai/mcp-tools.ts';
import { mcp } from '../worker/ai/mcp.ts';
import { sha256 } from '../worker/auth.ts';
import { flatten, setLocale } from './i18n.ts';
import type { Env } from '../worker/env.ts';

const frozen = JSON.parse(readFileSync(new URL('./fixtures/mcp-catalogue.json', import.meta.url), 'utf8'));
const messages = {};
flatten('mcp', JSON.parse(readFileSync(new URL('./locales/en/mcp.json', import.meta.url), 'utf8')), messages);
setLocale('en', [messages]);

// Pin the v4 additions alongside the existing catalogue fixture, including serialized property order.
const updatedHashes: Record<string, string> = {
  create_subscription: 'b305fc3cc640848d976e8048396dbe42f35b8531beedb231ccc5a4f8ae3a0019',
  list_subscriptions: '2204c5ba00b0fe7e62be6b8225f169f996a6b00eb38b2c1d0af6fe2bf7ae35af',
  save_subscription: '2219212dcee4059230f578ed27aac1cba5621f781d2bc6ca685bb60c7649d5b8',
  update_subscription: '7c65d17fc0f94f9db0ff308db52abd36280c2f439029c02cd5abe70b380cc93f',
  change_plan: 'c7700dda5230327397c811963b5c6da5d263b42cc0fa642aa7014299ba81e321',
  record_payment: 'b49e6c473e61c13efcc57f4654711cff57af3e6910955c01f38f352e0cf4b131',
  spending_stats: '69c7b6f97d76df89b75e944723d81db633b7f337b45c4d88e2c985f5d1517b5d',
  record_resale: '44eb14676dd432bd2c85712463c4c339ebfae53ed0a9666d2d1ebb894ea8df62',
};
const originalNames = frozen.catalogue.map((r: unknown[]) => r[0]);
originalNames.splice(originalNames.indexOf('record_transfer') + 1, 0, 'record_resale');
const catalogue = TOOLS.map((t) => [t.name, t.write ?? null, t.destructive ?? null, t.idempotent ?? null, t.description, JSON.stringify(t.inputSchema)]);
const expectedList = originalNames.map((name: string) => {
  const original = frozen.list.find((t: { name: string }) => t.name === name);
  if (!updatedHashes[name]) return original;
  const tool = TOOLS.find((t) => t.name === name)!;
  return {
    ...(original ?? {
      name,
      title: messages['mcp.tool.record_resale'] ?? 'mcp.tool.record_resale',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }),
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
});

test('phase2 catalogue preserves names, flags, descriptions and serialized schemas in order', () => {
  assert.deepEqual(
    catalogue.map((r) => r[0]),
    originalNames,
  );
  for (const r of catalogue) {
    const name = String(r[0]);
    if (updatedHashes[name]) assert.equal(createHash('sha256').update(JSON.stringify(r)).digest('hex'), updatedHashes[name], name);
    else
      assert.deepEqual(
        r,
        frozen.catalogue.find((row: unknown[]) => row[0] === name),
      );
  }
});

test('phase2 tools/list preserves the transport catalogue and read-token order', async () => {
  const raw = 'fictional-phase2-catalogue-token';
  const token = { id: 'fictional', hash: await sha256(raw), scope: 'write', lastUsedAt: new Date().toISOString() };
  const env = {
    DB: {
      prepare() {
        let key: string;
        return {
          bind(k: string) {
            key = k;
            return this;
          },
          async first() {
            return { value: JSON.stringify(key === 'mcpTokens' ? [token] : key === 'mcpTokenUse' ? {} : {}) };
          },
        };
      },
    },
  } as unknown as Env;
  const list = async () => {
    const response = await mcp(
      new Request('https://fictional.invalid/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      env,
    );
    assert.equal(response.status, 200);
    return ((await response.json()) as { result: { tools: unknown[] } }).result.tools;
  };
  assert.deepEqual(await list(), expectedList);
  token.scope = 'read';
  assert.deepEqual(
    await list(),
    expectedList.filter((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint),
  );
});

test('phase2 tool modules have no circular imports', () => {
  const visited = new Set<string>();
  const walk = (file: string, stack: string[]) => {
    assert.ok(!stack.includes(file), `circular import: ${[...stack, file].join(' -> ')}`);
    if (visited.has(file)) return;
    const source = readFileSync(new URL(`../worker/ai/${file}`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/from ['"]\.\/([^'"]+\.ts)['"]/g)) {
      if (
        [
          'mcp-tools.ts',
          'tool-kit.ts',
          'tool-views.ts',
          'read-tools.ts',
          'subscription-tools.ts',
          'share-tools.ts',
          'ledger-tools.ts',
          'report-tools.ts',
        ].includes(match[1])
      )
        walk(match[1], [...stack, file]);
    }
    visited.add(file);
  };
  walk('mcp-tools.ts', []);
});
