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
  create_subscription: '35dac75e386534c1c0e2283529c0aa6411e734e28d5572a552c8da5650a094c2',
  list_subscriptions: 'd59e43f2191bf32735c575b8145a7505984fb9e44cd59ee639b50df546a3bd50',
  save_subscription: '02179fc21efc1203635abef33c30b6e591eb7b1b5bd3ca8b461cd5771247150a',
  update_subscription: '53ed8a2b3ae071e8f7097b6d7b5ed67f99057f386212b2a4f4b935be7d03e9d2',
  change_plan: 'c7700dda5230327397c811963b5c6da5d263b42cc0fa642aa7014299ba81e321',
  record_payment: 'b49e6c473e61c13efcc57f4654711cff57af3e6910955c01f38f352e0cf4b131',
  spending_stats: '6237a3f461b17fc8a9010920d15769e53059017def5072a521d1764cce09ea27',
  get_insights: 'dd7078afff21208623104beafa2fe7b5c84bad31f7fc1bcc00fd34c41e72f993',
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
