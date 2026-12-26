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
  update_settings: 'c134fe676e7c930f4555bc3d4f80208b9bec8e8731d15ff1e0ecedf5832f753d',
  record_transfer: '4f909ebf5baab0dc134e215ef278f9b419ba4827980fe912fb18af4c9191f654',
  save_share_member: '5a0d652cf38c4e6c6e5bd1128afc9fd14926fe40529360c566a8e2022f71a3d9',
  batch_update_subscriptions: '1b9757810321b2fc3622a94813d0df7d7005bc33acef302358d0fe5d45445d73',
  get_subscription: '2f578e2b0601afaa5556a0338c60a14491c8fdb79f6a56cfc0e3b906c79a6ddf',
  create_subscription: 'e08a3aba642a9605d7e6a1cb2230e18b55238d0981296414bd4b2e367a07b313',
  list_subscriptions: 'daa13cef81e5d4dc85b2ff893ccec2a584795f3df6cd79e21ad06ec40747dddd',
  save_subscription: '0022abc9c0b4356503a5a1b5e477eee7e2235e57a5866ebd984aa974a7106f01',
  update_subscription: '37539f3986f7751a0cc06f73f0172c087c63ae9fcfc9e81eb9953304cea9de3b',
  change_plan: 'e102f172c7bf061c730a0348f7426237e43e8bf2139d041bafb3c9341399f9ba',
  record_payment: '6782d5dd0fc5cdb3156d9ae73623662825f66de67a31b8c5a12cf665847cffdb',
  spending_stats: '6237a3f461b17fc8a9010920d15769e53059017def5072a521d1764cce09ea27',
  get_insights: 'dd7078afff21208623104beafa2fe7b5c84bad31f7fc1bcc00fd34c41e72f993',
  record_resale: 'a4e9e42866b0ade30be16a3fd34a2c85a4f30c51e45bee030d12de9ac8eaca82',
  // 支付链路与瀑布流续航（#66）：支付方式支持默认资金卡、余额不足扣款策略与关联订阅
  update_payment_method: 'ce06d315535d8dd6a751f90c9d20b2215806ec641a6a5f1c74128d72c7607899',
  list_payment_methods: '40157e5cd9a909cb0182b8d8283d7f15c8b0820563236fc2e05cc1a064459643',
};
const originalNames = frozen.catalogue.map((r: unknown[]) => r[0]);
originalNames.splice(originalNames.indexOf('update_subscription') + 1, 0, 'batch_update_subscriptions');
originalNames.splice(originalNames.indexOf('record_transfer') + 1, 0, 'record_resale');
const catalogue = TOOLS.map((t) => [t.name, t.write ?? null, t.destructive ?? null, t.idempotent ?? null, t.description, JSON.stringify(t.inputSchema)]);
const expectedList = originalNames.map((name: string) => {
  const original = frozen.list.find((t: { name: string }) => t.name === name);
  if (!updatedHashes[name]) return original;
  const tool = TOOLS.find((t) => t.name === name)!;
  return {
    ...(original ?? {
      name,
      title: messages[`mcp.tool.${name}`] ?? `mcp.tool.${name}`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }),
    description: tool.description,
    // JSON-RPC does not serialize validation-only symbol metadata (emptyAsNull).
    inputSchema: JSON.parse(JSON.stringify(tool.inputSchema)),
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
