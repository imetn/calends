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
  list_payment_methods: '55117a615980c35a2f6f77de34a29e4bfd7df779880046bbab4b00b032684e05',
  update_payment_method: 'ed0b37b65433590f6f502ee6459a2cc5b34e05f70f03b5756051e94d36716ee2',
  update_settings: 'c134fe676e7c930f4555bc3d4f80208b9bec8e8731d15ff1e0ecedf5832f753d',
  record_transfer: '4f909ebf5baab0dc134e215ef278f9b419ba4827980fe912fb18af4c9191f654',
  save_share_member: '5a0d652cf38c4e6c6e5bd1128afc9fd14926fe40529360c566a8e2022f71a3d9',
  batch_update_subscriptions: '1b9757810321b2fc3622a94813d0df7d7005bc33acef302358d0fe5d45445d73',
  get_subscription: '2f578e2b0601afaa5556a0338c60a14491c8fdb79f6a56cfc0e3b906c79a6ddf',
  create_subscription: '5e5d25c4be59d92245a275a585ca2bafb30f35ff6dae8da74dcece732e93bc1c',
  list_subscriptions: 'daa13cef81e5d4dc85b2ff893ccec2a584795f3df6cd79e21ad06ec40747dddd',
  save_subscription: '4f332e2bdbe25f9e73f47d6b6d58fae91680016ff91450abed0b39ff6812e3a7',
  update_subscription: '34f7c6f76fa8eb5112cac3b0578629c21a19a20cc6a95f23118fe7e58cb7b0c3',
  change_price: '2c67756af54b15e11364c5d8a1a6da9d4f658484024588047e656e1682cae9e9',
  change_plan: 'ff1bc20ca7a49f8e2ba0400e4032e91b587a50bf22f28a361a1535a20b7f8d93',
  record_payment: '2b8b231f7f85f361f5cbdc021f7c250007ded4ff4d26bcc6057b21722228aed0',
  spending_stats: '6237a3f461b17fc8a9010920d15769e53059017def5072a521d1764cce09ea27',
  get_insights: 'dd7078afff21208623104beafa2fe7b5c84bad31f7fc1bcc00fd34c41e72f993',
  record_resale: 'a4e9e42866b0ade30be16a3fd34a2c85a4f30c51e45bee030d12de9ac8eaca82',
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

test('points wallets are restricted to POINTS_KINDS on MCP enable and expose points read fields', async () => {
  const { FALLBACK_FX } = await import('./billing.ts');
  const { DEFAULT_SETTINGS } = await import('./types.ts');
  const update = TOOLS.find((x) => x.name === 'update_payment_method')!;
  const list = TOOLS.find((x) => x.name === 'list_payment_methods')!;
  let st = {
    subscriptions: [
      {
        id: 's1',
        name: 'Cloud Sub',
        category: 'Cloud',
        tags: [],
        price: 10,
        currency: 'USD',
        cycle: { unit: 'month' as const, every: 1 },
        start: '2026-12-01',
        methodId: 'gift',
        status: 'active' as const,
      },
    ],
    methods: [] as Array<Record<string, unknown>>,
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD', timezone: 'UTC' },
    fx: FALLBACK_FX,
  };
  const ctx = {
    env: {} as Env,
    overlay: new Map(),
    access: { client: 'mcp' as const, scope: 'write' as const },
    store: {
      loadState: async () => structuredClone(st),
      saveLedgerEdit: async (patch: { methods?: Array<Record<string, unknown>> }) => {
        if (patch.methods) {
          for (const m of patch.methods) {
            const idx = st.methods.findIndex((x) => x.id === m.id);
            if (idx >= 0) st.methods[idx] = m;
            else st.methods.push(m);
          }
        }
      },
    },
  };
  for (const kind of ['appstore', 'credit', 'debit', 'alipay', 'wechat', 'other']) {
    await assert.rejects(
      () =>
        update.run(
          { action: 'create', id: `bad-${kind}`, set: { name: `Bad ${kind}`, kind, currency: 'USD', points: { unit: 'pt', rate: 100 } } },
          ctx as never,
        ),
      /set\.points/,
    );
  }
  for (const kind of ['prepaid', 'giftcard']) {
    const id = kind === 'giftcard' ? 'gift' : `ok-${kind}`;
    await update.run(
      {
        action: 'create',
        id,
        set: {
          name: `Points ${kind}`,
          kind,
          currency: 'USD',
          points: { unit: 'pt', rate: 100 },
          balanceAsOf: '2026-12-29',
        },
        points_balance: 500,
      },
      ctx as never,
    );
  }
  await update.run(
    {
      method: 'gift',
      top_up: { points: 200, date: '2026-12-29', cost: 2, cost_currency: 'USD' },
    },
    ctx as never,
  );
  const res = (await list.run({ topup_months: 6 }, ctx as never)) as {
    items: Array<{
      id: string;
      points_balance: number;
      top_ups: Array<{ points?: number; amount: number }>;
      runway: { points_monthly_drain?: number } | null;
      topup: { points_need?: number; points_min_need?: number } | null;
    }>;
  };
  const gift = res.items.find((x) => x.id === 'gift')!;
  assert.equal(gift.top_ups[0].points, 200);
  assert.equal(gift.top_ups[0].amount, 2);
  assert.equal(gift.runway?.points_monthly_drain, 1000);
  assert.ok(gift.topup && typeof gift.topup.points_need === 'number' && gift.topup.points_need > 0);
  assert.ok(typeof gift.topup.points_min_need === 'number' && gift.topup.points_min_need > 0);
});
