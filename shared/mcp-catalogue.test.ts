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
  // 界面偏好多一项 wallet-view（钱包页看单张还是总览）
  update_settings: '5cd7480d919cad9985941ff380c8860ebbfe8cc8003b3f29a9a5ddab7b6a01a0',
  record_transfer: '4f909ebf5baab0dc134e215ef278f9b419ba4827980fe912fb18af4c9191f654',
  save_share_member: '5a0d652cf38c4e6c6e5bd1128afc9fd14926fe40529360c566a8e2022f71a3d9',
  batch_update_subscriptions: '1b9757810321b2fc3622a94813d0df7d7005bc33acef302358d0fe5d45445d73',
  get_subscription: '2f578e2b0601afaa5556a0338c60a14491c8fdb79f6a56cfc0e3b906c79a6ddf',
  create_subscription: 'b948e000fca82ff672394aa44d35fd999e3deee4e2e666599c62dc5d89215d1d',
  list_subscriptions: 'daa13cef81e5d4dc85b2ff893ccec2a584795f3df6cd79e21ad06ec40747dddd',
  save_subscription: '9d3ddb3eea5a65155a9ebf19beff2fe5d17ad764778032b5810ef2e526348109',
  update_subscription: '3f98a61bd6649bf2daf0ae1ed3c5be081fede77bf4f0fbce9b744f2876f5aed2',
  change_plan: '623799907a1be267866e4b12012961a6f4c5524fd90a5033f183c221aebff72a',
  record_payment: 'ce95ddc825d4954bbe40c52c0a4fbd4b965cceb949d51f7a36f202f7886d3205',
  spending_stats: '6237a3f461b17fc8a9010920d15769e53059017def5072a521d1764cce09ea27',
  get_insights: 'dd7078afff21208623104beafa2fe7b5c84bad31f7fc1bcc00fd34c41e72f993',
  record_resale: 'a4e9e42866b0ade30be16a3fd34a2c85a4f30c51e45bee030d12de9ac8eaca82',
  // 三层账户：列表多一个 layer，默认资金源说明只能指向前面的层。
  // 支付链路、子资金池与三跳路由（#66）：支付方式支持 parent_id/pool_role/默认资金源，订阅与扣款支持 via_method
  update_payment_method: '37ffeb449d023afd326129b86e2ae5ae2f799ad7bba8dfe7442ffa8247b66333',
  list_payment_methods: 'e32e07d40d72c22d92e036556aa73fcbc86808e0a54e71cbd0a507428d6e8d14',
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
