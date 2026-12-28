// 插件平台 Step 2：合租非破坏性动作、原子组合提案与打包收款一图多绑。
// 全部在临时数据库与临时对象目录上跑真实的 Worker 函数，只用虚构数据与虚构成员。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { openD1 } from '../docker/d1.mjs';
import { openR2 } from '../docker/r2.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import mcp from '../shared/locales/en/mcp.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import { loadState, putKv, upsert } from '../worker/store.ts';
import { exportAll, parseBackup, restoreAll } from '../worker/backup.ts';
import { installBundle } from '../worker/plugins/store.ts';
import {
  MAX_PROPOSAL_STEPS,
  PROPOSAL_ACTIONS,
  PROPOSAL_FAILURE_LIMIT,
  PROPOSAL_RATE_LIMIT,
  assertPreserved,
  confirmProposal,
  createProposal,
  diffSubscription,
  previewBatch,
} from '../worker/plugins/proposals.ts';
import { relinkFile, storeBundledReceiptFile, storeFile, uploadBundledReceipt } from '../worker/files.ts';
import { todayIn } from '../shared/billing.ts';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const dirs = [];
let migrated = false;
async function freshEnv(name) {
  const d = mkdtempSync(join(tmpdir(), `calends-plugin-batch-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')), FILES: openR2(join(d, 'files')) };
  // ensureMigrated 每个进程只跑一次：之后的库手动建表
  if (!migrated) {
    await ensureMigrated(env);
    migrated = true;
  } else for (const m of MIGRATIONS) await env.DB.batch(m.statements.map((x) => env.DB.prepare(x)));
  return env;
}
const rejects = async (p, status, code) => {
  await assert.rejects(p, (e) => {
    assert.equal(e.status, status, `${e.message} status`);
    if (code) assert.equal(e.code, code, e.message);
    return true;
  });
};
const sub = (id, patch = {}) => ({
  id,
  name: `Fictional ${id}`,
  category: 'Software',
  tags: [],
  price: 12,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
  ...patch,
});
const MAIN_JS = "calends.surface('calendar', { render: () => null });\n";
const PLUGIN = 'dev.fictional.carpool';
const manifest = {
  id: PLUGIN,
  name: 'Fictional Carpool',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: ['share:collections'], writes: ['proposal:write'], contexts: ['app'], egress: [] },
  contributes: { surfaces: [{ id: 'calendar', slot: 'family.view', title: 'Calendar' }] },
  main: 'main.js',
  assets: { 'main.js': sha(MAIN_JS) },
};
async function batchEnv(name) {
  const env = await freshEnv(name);
  await installBundle(env, { manifest, assets: { 'main.js': MAIN_JS } });
  await upsert(env, 'subscriptions', 'sa', sub('sa'));
  await upsert(env, 'subscriptions', 'sb', sub('sb'));
  return env;
}
const step = (action, args) => ({ action, args });
const ownerShare = (id) => step('set_share', { subscription: id, role: 'owner', seats: 3, since: '2026-01-01' });
const alice = (id, fee) =>
  step('save_share_member', { subscription: id, name: 'Fictional Alice', fee, fee_currency: 'USD', bill_every: 1, joined: '2026-01-01' });
const receive = (id, period, amount) =>
  step('record_receivable', { subscription: id, member: 'Fictional Alice', periods: [period], amount, currency: 'USD', date: period.replace(/-01$/, '-05') });
/** 两车开启合租、加入同一个新成员、每车记两笔收款：正好 8 步 */
const fullBatch = () => ({
  steps: [
    ownerShare('sa'),
    ownerShare('sb'),
    alice('sa', 4),
    alice('sb', 6),
    receive('sa', '2026-01-01', 4),
    receive('sa', '2026-02-01', 4),
    receive('sb', '2026-01-01', 6),
    receive('sb', '2026-02-01', 6),
  ],
});

before(() => setLocale('en', [flatten('core', core), flatten('server', server), flatten('mcp', mcp)]));
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('动作白名单：在原有四个之外只加 set_share 与 save_share_member', () => {
  assert.deepEqual(
    [...PROPOSAL_ACTIONS],
    ['create_subscription', 'update_subscription', 'record_payment', 'record_receivable', 'set_share', 'save_share_member'],
  );
  assert.equal(MAX_PROPOSAL_STEPS, 8);
});

test('plugin proposals and tool previews retain subscription extensions through confirmation', async () => {
  const env = await batchEnv('extensions');
  const cycle = { unit: 'month', every: 1 };
  const perk = { id: 'bonus', name: 'Fictional bonus', cycle };
  const payment = { date: '2026-01-01', amount: 12, futurePayment: 4 };
  const rich = sub('sa', {
    futureSub: 1,
    perks: [{ ...perk, futurePerk: 2, cycle: { ...cycle, futureCycle: 3 } }],
    payments: [payment],
    share: { role: 'owner', seats: 2, members: [], futureShare: 5 },
  });
  await upsert(env, 'subscriptions', 'sa', rich);
  const current = async () => (await loadState(env, false)).subscriptions.find((s) => s.id === 'sa');
  const check = (s) => {
    assert.equal(s.futureSub, 1);
    assert.equal(s.perks[0].futurePerk, 2);
    assert.equal(s.perks[0].cycle.futureCycle, 3);
    assert.deepEqual(
      s.payments.find((p) => p.date === payment.date),
      payment,
    );
    assert.equal(s.share.futureShare, 5);
  };
  for (const action of [
    step('update_subscription', { subscription: 'sa', set: { perk_patch: { id: perk.id, used: true } } }),
    step('update_subscription', { subscription: 'sa', set: { perks: [{ ...perk, note: 'Revised' }] } }),
    step('record_payment', { subscription: 'sa', date: '2026-02-01', amount: 12 }),
    ownerShare('sa'),
  ]) {
    const before = await current();
    const preview = await previewBatch(env, [action], await loadState(env, false), { explain: true });
    check(preview.changed[0]);
    if (action.args.set?.perks) assert.deepEqual(preview.steps[0].args.set.perks, action.args.set.perks);
    const proposal = await createProposal(env, PLUGIN, action);
    assert.deepEqual(await current(), before);
    await confirmProposal(env, proposal.proposalId);
    const saved = await current();
    check(saved);
    assert.notDeepEqual(saved, before);
    if (action.args.set?.perk_patch) assert.equal(saved.perks[0].used, true);
  }
  const saved = await current();
  assert.equal(saved.perks[0].note, 'Revised');
  assert.equal(saved.payments.length, 2);
  assert.equal(saved.share.seats, 3);
});

test('plugin proposals refuse lossy perk and contract removal before issuing a ticket', async () => {
  const env = await batchEnv('lossy');
  const rich = sub('sa', {
    perks: [{ id: 'bonus', name: 'Fictional bonus', futurePerk: 1 }],
    contract: { start: '2026-01-01', term: { unit: 'year', every: 1 }, futureContract: 2 },
  });
  await upsert(env, 'subscriptions', 'sa', rich);
  const before = await loadState(env, false);
  for (const set of [{ perk_patch: { id: 'bonus', remove: true } }, { perks: [] }, { contract: null }]) {
    const action = step('update_subscription', { subscription: 'sa', set });
    await assert.rejects(previewBatch(env, [action], before, { explain: true }), /lossy_write/);
    await rejects(createProposal(env, PLUGIN, action), 400, 'invalid_proposal');
    assert.deepEqual(await loadState(env, false), before);
  }
});

test('confirmation rechecks contract removal against extensions added after preview', async () => {
  const env = await batchEnv('recheck');
  const contract = { start: '2026-01-01', term: { unit: 'year', every: 1 } };
  await upsert(env, 'subscriptions', 'sa', sub('sa', { contract }));
  const action = step('update_subscription', { subscription: 'sa', set: { contract: null } });
  const proposal = await createProposal(env, PLUGIN, action);
  // Keep updatedAt unchanged so confirmation reaches the fresh projection check.
  await env.DB.prepare("UPDATE subscriptions SET data=json_set(data, '$.contract.futureContract', 2) WHERE id='sa'").run();
  await rejects(confirmProposal(env, proposal.proposalId), 400, 'invalid_proposal');
  assert.deepEqual((await loadState(env, false)).subscriptions.find((s) => s.id === 'sa').contract, { ...contract, futureContract: 2 });
});

test('set_share：只放行 owner，不许停掉合租、改成参与者或清空起始日与收款基准', async () => {
  const env = await batchEnv('set-share');
  for (const role of ['none', 'member', undefined, 'OWNER'])
    await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role })), 403, 'action_forbidden');
  await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', since: null })), 403, 'action_forbidden');
  await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', collect_from: null })), 403, 'action_forbidden');
  const v = await createProposal(env, PLUGIN, ownerShare('sa'));
  assert.equal(v.action, 'set_share');
  assert.equal(v.steps.length, 1);
  assert.deepEqual(v.steps[0].summary, v.summary, 'the legacy single-step fields mirror steps[0]');
  assert.ok(v.diff.some((d) => d.field === 'share'));
  assert.equal((await loadState(env, false)).subscriptions.find((s) => s.id === 'sa').share, undefined, 'nothing is written before confirmation');
  const r = await confirmProposal(env, v.proposalId);
  assert.deepEqual(r.results, [{ action: 'set_share', subscriptionId: 'sa' }]);
  assert.equal((await loadState(env, false)).subscriptions.find((s) => s.id === 'sa').share.role, 'owner');
});

test('save_share_member：新增与调价放行，宿主分配 ID，不许清空期初结清、退出、退款或解绑名册', async () => {
  const env = await batchEnv('member');
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  await rejects(createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Bob', id: 'mine' })), 403, 'action_forbidden');
  for (const k of ['paid_until', 'left', 'leave_refund', 'person', 'joined'])
    await rejects(createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Bob', [k]: null })), 403, 'action_forbidden');
  const add = await createProposal(env, PLUGIN, alice('sa', 4));
  const memberId = add.steps[0].createdMemberId;
  assert.ok(memberId);
  const done = await confirmProposal(env, add.proposalId);
  assert.equal(done.results[0].memberId, memberId, 'the confirmed member id is the one shown in the preview');
  const st = await loadState(env, false);
  const m = st.subscriptions.find((s) => s.id === 'sa').share.members[0];
  assert.equal(m.id, memberId);
  assert.equal(st.people.length, 1);
  assert.equal(m.personId, st.people[0].id);
  // 调价：更新已有成员
  const raise = await createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', member: memberId, fee: 5 }));
  assert.equal(raise.steps[0].createdMemberId, undefined);
  await confirmProposal(env, raise.proposalId);
  assert.equal((await loadState(env, false)).people.length, 1, 'updating a member never creates another roster person');
});

test('组合提案：两车开合租、同一新成员只建一份名册、四笔收款，确认后一次落盘并返回全部收款 ID', async () => {
  const env = await batchEnv('batch');
  const before = await loadState(env, false);
  const v = await createProposal(env, PLUGIN, fullBatch());
  assert.equal(v.steps.length, 8);
  assert.deepEqual(
    v.steps.map((s) => s.action),
    fullBatch().steps.map((s) => s.action),
  );
  assert.deepEqual(
    v.steps.map((s) => s.summary.subscriptionId),
    ['sa', 'sb', 'sa', 'sb', 'sa', 'sa', 'sb', 'sb'],
  );
  assert.ok(v.steps[2].createdMemberId && v.steps[3].createdMemberId);
  const receiptIds = v.steps.slice(4).map((s) => s.createdReceiptId);
  assert.ok(receiptIds.every(Boolean));
  assert.equal(new Set(receiptIds).size, 4);
  // 预演不写任何东西
  const mid = await loadState(env, false);
  assert.equal(mid.rev, before.rev);
  assert.deepEqual(mid.people ?? [], []);
  const r = await confirmProposal(env, v.proposalId);
  assert.equal(r.confirmed, true);
  assert.equal(r.results.length, 8);
  assert.deepEqual(
    r.results.slice(4).map((x) => x.receiptId),
    receiptIds,
  );
  assert.deepEqual(
    r.results.slice(4).map((x) => x.date),
    ['2026-01-05', '2026-02-05', '2026-01-05', '2026-02-05'],
  );
  const st = await loadState(env, false);
  assert.ok(st.rev > before.rev);
  assert.equal(st.people.length, 1, 'the same new member on two plans creates exactly one roster person');
  const [a, b] = ['sa', 'sb'].map((id) => st.subscriptions.find((s) => s.id === id));
  assert.equal(a.share.role, 'owner');
  assert.equal(b.share.role, 'owner');
  assert.equal(a.share.members[0].personId, st.people[0].id);
  assert.equal(b.share.members[0].personId, st.people[0].id);
  assert.equal(a.share.members[0].id, r.results[2].memberId);
  assert.deepEqual(
    a.share.members[0].receipts.map((x) => x.id),
    receiptIds.slice(0, 2),
  );
  assert.deepEqual(
    b.share.members[0].receipts.map((x) => x.id),
    receiptIds.slice(2),
  );
  await rejects(confirmProposal(env, v.proposalId), 409, 'proposal_used');
});

test('组合提案：确认前第二条订阅被改过返回 409，整批回滚，第一条零写入', async () => {
  const env = await batchEnv('conflict');
  const v = await createProposal(env, PLUGIN, {
    steps: [
      step('update_subscription', { subscription: 'sa', set: { notes: 'Fictional A' } }),
      step('update_subscription', { subscription: 'sb', set: { notes: 'Fictional B' } }),
    ],
  });
  const rev = (await loadState(env, false)).rev;
  await new Promise((r) => setTimeout(r, 5)); // updatedAt 精确到毫秒
  await upsert(env, 'subscriptions', 'sb', { ...sub('sb'), name: 'Fictional renamed' });
  await rejects(confirmProposal(env, v.proposalId), 409, 'write_conflict');
  const st = await loadState(env, false);
  assert.equal(st.subscriptions.find((s) => s.id === 'sa').notes, undefined, 'the first subscription is untouched');
  assert.equal(st.subscriptions.find((s) => s.id === 'sb').notes, undefined);
  assert.equal(st.rev, rev + 1, 'only the outside edit moved the revision');
});

test('组合提案：1 到 8 步、请求体 32 KiB 上限、每步只改一条订阅、不能混用 action 与 steps', async () => {
  const env = await batchEnv('limits');
  const note = step('update_subscription', { subscription: 'sa', set: { notes: 'Fictional' } });
  await rejects(createProposal(env, PLUGIN, { steps: Array.from({ length: 9 }, () => note) }), 400, 'invalid_request');
  await rejects(createProposal(env, PLUGIN, { steps: [] }), 400, 'invalid_request');
  await rejects(createProposal(env, PLUGIN, { steps: 'x' }), 400, 'invalid_request');
  await rejects(createProposal(env, PLUGIN, { action: 'update_subscription', args: {}, steps: [note] }), 400, 'invalid_request');
  const big = (n) => step('update_subscription', { subscription: 'sa', set: { notes: 'x'.repeat(12_000) + n } });
  await rejects(createProposal(env, PLUGIN, { steps: [big(1), big(2), big(3)] }), 413, 'too_large');
  // 任何一步不合规，整份提案都不成立
  await rejects(createProposal(env, PLUGIN, { steps: [note, step('delete_subscription', { subscription: 'sb' })] }), 403, 'action_forbidden');
  await rejects(createProposal(env, PLUGIN, { steps: [note, step('set_share', { subscription: 'sb', role: 'none' })] }), 403, 'action_forbidden');
  // 一步里顺带新建分类也算越界
  await rejects(
    createProposal(env, PLUGIN, { steps: [step('update_subscription', { subscription: 'sa', set: { category: 'Fictional new' }, create_category: true })] }),
    400,
    'proposal_scope',
  );
  assert.equal((await loadState(env, false)).subscriptions.find((s) => s.id === 'sa').notes, undefined);
});

test('一图多绑：1 份对象、3 条记录共享 receipt_group 且不算重复；再挂到第 4 笔才标重复；备份与恢复保留分组', async () => {
  const env = await batchEnv('bundle');
  const v = await createProposal(env, PLUGIN, fullBatch());
  const { results } = await confirmProposal(env, v.proposalId);
  const [ja, fa, jb, fb] = results.slice(4).map((r) => ({ subId: r.subscriptionId, date: r.date, receiptId: r.receiptId }));
  const body = new TextEncoder().encode('%PDF-1.7\nfictional bundled receipt\n');
  const res = await storeBundledReceiptFile(env, body, 'bundle.pdf', [ja, fa, jb]);
  assert.ok(res.receiptGroup);
  assert.equal(res.files.length, 3);
  assert.ok(res.files.every((f) => f.receiptGroup === res.receiptGroup && !f.dupReceipt && f.kind === 'receipt'));
  const objects = await env.FILES.list({ prefix: 'files/' });
  assert.equal(objects.objects.length, 1, 'the content is stored once');
  let files = (await loadState(env, false)).files;
  assert.equal(files.length, 3);
  assert.ok(files.every((f) => !f.dupReceipt));
  // 同一张图再单独挂到一笔不相关的收款：两个逻辑凭证，标出重复
  const lone = await storeFile(env, body, 'again.pdf', { subId: fb.subId, kind: 'receipt', date: fb.date, receiptId: fb.receiptId });
  assert.equal(lone.dupReceipt, true);
  assert.equal(lone.receiptGroup, undefined);
  files = (await loadState(env, false)).files;
  assert.equal(files.length, 4);
  assert.ok(files.every((f) => f.dupReceipt));
  // 挂法校验：收款不存在、超过 8 笔、重复挂同一笔、空文件都拒绝
  await rejects(storeBundledReceiptFile(env, body, 'x.pdf', [{ ...ja, receiptId: 'ghost' }]), 400);
  await rejects(
    storeBundledReceiptFile(
      env,
      body,
      'x.pdf',
      Array.from({ length: 9 }, () => ja),
    ),
    400,
  );
  await rejects(storeBundledReceiptFile(env, body, 'x.pdf', [ja, ja]), 400);
  await rejects(storeBundledReceiptFile(env, new Uint8Array(), 'x.pdf', [ja]), 400);
  // 接口：挂法与文件名走请求头
  const routed = await uploadBundledReceipt(
    new Request('http://x/api/files/bundle-receipt', {
      method: 'POST',
      body: new TextEncoder().encode('%PDF-1.7\nsecond bundle\n'),
      headers: { 'x-file-name': encodeURIComponent('second.pdf'), 'x-file-anchors': encodeURIComponent(JSON.stringify([fa, fb])) },
    }),
    env,
  );
  assert.equal(routed.files.length, 2);
  assert.ok(routed.receiptGroup && routed.receiptGroup !== res.receiptGroup);
  await rejects(uploadBundledReceipt(new Request('http://x', { method: 'POST', body: body, headers: { 'x-file-anchors': 'not-json' } }), env), 400);
  // 备份导出带 receiptGroup，恢复后照旧共享分组、不标重复
  const backup = JSON.parse(JSON.stringify(await exportAll(env)));
  const grouped = backup.files.filter((f) => f.receiptGroup === res.receiptGroup);
  assert.equal(grouped.length, 3);
  await restoreAll(env, parseBackup(backup));
  files = (await loadState(env, false)).files;
  assert.equal(files.filter((f) => f.receiptGroup === res.receiptGroup).length, 3);
  // 旧备份没有分组：按未分组恢复，同一内容挂在多笔收款上照常提示重复
  const legacy = { ...backup, files: backup.files.map(({ receiptGroup: _g, ...f }) => f) };
  await restoreAll(env, parseBackup(legacy));
  files = (await loadState(env, false)).files;
  assert.ok(files.every((f) => f.receiptGroup === undefined));
  assert.ok(files.filter((f) => f.name === 'bundle.pdf').every((f) => f.dupReceipt));
});

test('零插件：带分组的文件不改变备份版本（仍为 v4）', async () => {
  const env = await freshEnv('zero');
  await upsert(env, 'subscriptions', 'sa', {
    ...sub('sa'),
    share: {
      role: 'owner',
      seats: 3,
      since: '2026-01-01',
      members: [
        {
          id: 'm1',
          name: 'Fictional Alice',
          share: 4,
          fee: 4,
          feeCurrency: 'USD',
          billEvery: 1,
          joined: '2026-01-01',
          receipts: [
            { id: 'r1', date: '2026-01-05', amount: 4, currency: 'USD', periods: ['2026-01-01'] },
            { id: 'r2', date: '2026-02-05', amount: 4, currency: 'USD', periods: ['2026-02-01'] },
          ],
        },
      ],
    },
  });
  const body = new TextEncoder().encode('%PDF-1.7\nzero plugin bundle\n');
  const res = await storeBundledReceiptFile(env, body, 'z.pdf', [
    { subId: 'sa', date: '2026-01-05', receiptId: 'r1' },
    { subId: 'sa', date: '2026-02-05', receiptId: 'r2' },
  ]);
  assert.equal(res.files.length, 2);
  const backup = await exportAll(env);
  assert.equal(backup.version, 4);
  assert.equal(backup.plugins, undefined);
  assert.ok(backup.files.every((f) => f.receiptGroup === res.receiptGroup));
  // 只挂一笔时不分组
  const single = await storeBundledReceiptFile(env, new TextEncoder().encode('%PDF-1.7\nsingle\n'), 's.pdf', [
    { subId: 'sa', date: '2026-01-05', receiptId: 'r1' },
  ]);
  assert.equal(single.receiptGroup, null);
  assert.equal(single.files[0].receiptGroup, undefined);
});

// ---------- 三方审查回归：提案脱敏、代付隔离、精确 ID、非破坏性白名单 ----------
const LEAK = /Fictional|Secret|Alice|sa\b|sb\b/;
const leakFree = async (p, status, code) => {
  await assert.rejects(p, (e) => {
    assert.equal(e.status, status, `${e.message} status`);
    if (code) assert.equal(e.code, code, e.message);
    assert.ok(!LEAK.test(e.message), `error text must not carry ledger text: ${e.message}`);
    return true;
  });
};
const today = () => todayIn('UTC');

test('提案错误脱敏：名字引用、找不到的订阅、工具报错都只回固定错误码与无实体文案', async () => {
  const env = await batchEnv('sanitize');
  // 不认名字：订阅必须是精确 ID
  await leakFree(createProposal(env, PLUGIN, step('update_subscription', { subscription: 'Fictional sa', set: { notes: 'x' } })), 404, 'not_found');
  await leakFree(createProposal(env, PLUGIN, step('update_subscription', { subscription: 'Fictional', set: { notes: 'x' } })), 404, 'not_found');
  await leakFree(createProposal(env, PLUGIN, step('update_subscription', { subscription: 'ghost', set: { notes: 'x' } })), 404, 'not_found');
  // 工具自己的报错（未知分类会列出已有分类）换成固定说明
  await leakFree(
    createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { category: 'Fictional unknown' } })),
    400,
    'invalid_proposal',
  );
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  await confirmProposal(env, (await createProposal(env, PLUGIN, alice('sa', 4))).proposalId);
  // 成员只认精确 ID 或唯一同名，模糊片段不给候选
  await leakFree(createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', member: 'Ali', fee: 5 })), 404, 'not_found');
  await leakFree(
    createProposal(
      env,
      PLUGIN,
      receive('sa', '2026-01-01', 4).args.member && step('record_receivable', { subscription: 'sa', member: 'Alic', periods: ['2026-01-01'] }),
    ),
    404,
    'not_found',
  );
  // 名册人员只认精确 ID
  await leakFree(
    createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Bob', person: 'Fictional Alice' })),
    404,
    'not_found',
  );
  // 顶层 shift_billing 与 set.shift_billing 都拦
  await leakFree(
    createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { start: '2026-01-02' }, shift_billing: true })),
    403,
    'action_forbidden',
  );
  await leakFree(
    createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { start: '2026-01-02', shift_billing: true } })),
    403,
    'action_forbidden',
  );
});

test('代付隔离：代付订阅不可见不可改，只在代付里的人不被认领，收款不许记成代付', async () => {
  const env = await batchEnv('proxy');
  await upsert(env, 'subscriptions', 'px', sub('px', { proxy: { forName: 'Fictional Secret', personId: 'p-secret' } }));
  await putKv(env, 'people', [{ id: 'p-secret', name: 'Fictional Secret' }]);
  await leakFree(createProposal(env, PLUGIN, step('update_subscription', { subscription: 'px', set: { notes: 'x' } })), 404, 'not_found');
  await leakFree(createProposal(env, PLUGIN, step('set_share', { subscription: 'px', role: 'owner', seats: 3 })), 404, 'not_found');
  await leakFree(
    createProposal(env, PLUGIN, step('record_receivable', { subscription: 'px', kind: 'proxy', periods: ['2026-01-01'] })),
    403,
    'action_forbidden',
  );
  await leakFree(createProposal(env, PLUGIN, step('record_receivable', { person: 'Fictional Secret' })), 403, 'action_forbidden');
  // 新建订阅也不许带代付
  await rejects(
    createProposal(
      env,
      PLUGIN,
      step('create_subscription', {
        name: 'Fictional new',
        price: 1,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        start: '2026-01-01',
        proxy: { for_name: 'x' },
      }),
    ),
    400,
  );
  // 只在代付里出现的人既不能被引用，也不会被同名认领：新成员另建一份名册
  await leakFree(
    createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Secret', person: 'p-secret' })),
    404,
    'not_found',
  );
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  const v = await createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Secret', fee: 3, fee_currency: 'USD' }));
  assert.deepEqual(v.createdPeople, ['Fictional Secret'], 'a new roster person is announced, not created silently');
  await confirmProposal(env, v.proposalId);
  const st = await loadState(env, false);
  const m = st.subscriptions.find((s) => s.id === 'sa').share.members[0];
  assert.notEqual(m.personId, 'p-secret');
  assert.equal(st.people.length, 2);
  assert.equal(st.subscriptions.find((s) => s.id === 'px').notes, undefined);
});

test('set_share 守卫：不翻转参与的合租、不回溯规则、不缩座位、不改已有起始日与收款基准', async () => {
  const env = await batchEnv('set-share-guard');
  await upsert(env, 'subscriptions', 'sm', sub('sm', { share: { role: 'member', seats: 3, ownerName: 'Fictional Owner', members: [] } }));
  await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sm', role: 'owner', seats: 3 })), 403, 'action_forbidden');
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  await confirmProposal(env, (await createProposal(env, PLUGIN, alice('sa', 4))).proposalId);
  await rejects(
    createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', rule: { fee: 5 }, rule_from: '2020-01-01' })),
    403,
    'action_forbidden',
  );
  await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', seats: 1 })), 403, 'action_forbidden');
  await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', since: '2026-02-01' })), 403, 'action_forbidden');
  await rejects(createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', collect_from: '2026-02-01' })), 403, 'action_forbidden');
  // 原样的起始日、够用的座位、今天起的规则照常放行
  const ok = await createProposal(
    env,
    PLUGIN,
    step('set_share', {
      subscription: 'sa',
      role: 'owner',
      seats: 2,
      since: '2026-01-01',
      rule: { fee: 5, fee_currency: 'USD', bill_every: 1 },
      rule_from: today(),
    }),
  );
  const rule = ok.steps[0].diff.find((d) => d.field === 'share').share.find((c) => c.kind === 'rule');
  assert.deepEqual(rule.after, { fee: 5, currency: 'USD', billEvery: 1 });
  assert.equal((await loadState(env, false)).subscriptions.find((s) => s.id === 'sm').share.ownerName, 'Fictional Owner');
});

test('save_share_member 白名单：更新只许调价与改跟随规则，生效日不回溯，新成员也不许清空与空白串', async () => {
  const env = await batchEnv('member-guard');
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  const added = await createProposal(env, PLUGIN, {
    steps: [
      step('save_share_member', {
        subscription: 'sa',
        name: 'Fictional Alice',
        fee: 4,
        fee_currency: 'USD',
        bill_every: 1,
        joined: '2026-01-01',
        contact: '@fictional',
        note: 'Fictional note',
        paid_until: '2026-01-31',
      }),
    ],
  });
  const id = added.steps[0].createdMemberId;
  await confirmProposal(env, added.proposalId);
  const upd = (extra) => createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', member: id, ...extra }));
  for (const extra of [
    { left: '2026-03-01' },
    { leave_refund: { amount: 1 } },
    { paid_until: '2026-01-15' },
    { joined: '2026-02-01' },
    { person: 'p1' },
    { name: 'Fictional renamed' },
    { exempt: true },
    { first_period: 'free' },
    { first_amount: 1 },
    { contact: '@other' },
    { contact_via: 'Telegram' },
    { account: 'acc' },
    { note: 'other' },
    { source: 'group' },
    { fee: 5, fee_from: '2020-01-01' },
    { contact: '' },
  ])
    await rejects(upd(extra), 403, 'action_forbidden');
  for (const extra of [{ first_amount: null }, { contact: '  ' }, { note: '' }, { source: ' ' }, { account: '' }, { contact_via: '' }])
    await rejects(createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Bob', ...extra })), 403, 'action_forbidden');
  // 调价放行，差异逐项列出新收费与生效日
  const raise = await upd({ fee: 6, fee_from: today() });
  const fees = raise.steps[0].diff.find((d) => d.field === 'share').share.filter((c) => c.kind === 'memberFee');
  assert.equal(fees.length, 1, 'backfilling the unchanged original fee point is not shown as a fee change');
  const [fee] = fees;
  assert.equal(fee.member, 'Fictional Alice');
  assert.equal(fee.fee, 6);
  assert.equal(fee.currency, 'USD');
  assert.equal(fee.from, today());
  await confirmProposal(env, raise.proposalId);
  const m = (await loadState(env, false)).subscriptions.find((s) => s.id === 'sa').share.members[0];
  assert.equal(m.contact, '@fictional');
  assert.equal(m.note, 'Fictional note');
  assert.ok(
    m.receipts.some((r) => r.opening),
    'the opening settlement survives a fee change',
  );
});

test('后置不变量：既有收款、免收、联系方式与名册关联被删改即拒绝，新增照常', () => {
  const base = sub('sa', {
    share: {
      role: 'owner',
      seats: 3,
      members: [
        {
          id: 'm1',
          name: 'Fictional Alice',
          share: 4,
          personId: 'p1',
          contact: '@a',
          joined: '2026-01-01',
          receipts: [{ id: 'r1', date: '2026-01-05', amount: 4, currency: 'USD', periods: ['2026-01-01'] }],
          waivers: [{ id: 'w1', date: '2026-02-05', periods: ['2026-02-01'] }],
        },
      ],
    },
  });
  const withMember = (patch) => ({ ...base, share: { ...base.share, members: [{ ...base.share.members[0], ...patch }] } });
  const forbidden = (after) =>
    assert.throws(
      () => assertPreserved(base, after),
      (e) => e.code === 'action_forbidden',
    );
  forbidden(withMember({ receipts: [] }));
  forbidden(withMember({ receipts: [{ id: 'r1', date: '2026-01-05', amount: 3, currency: 'USD', periods: ['2026-01-01'] }] }));
  forbidden(withMember({ waivers: [] }));
  forbidden(withMember({ contact: undefined }));
  forbidden(withMember({ personId: 'p2' }));
  forbidden(withMember({ joined: '2026-02-01' }));
  forbidden({ ...base, share: { ...base.share, members: [] } });
  forbidden({ ...base, share: { ...base.share, role: 'member' } });
  forbidden({ ...base, share: undefined });
  assertPreserved(
    base,
    withMember({ receipts: [...base.share.members[0].receipts, { id: 'r2', date: '2026-03-05', amount: 4, currency: 'USD', periods: ['2026-03-01'] }] }),
  );
  assertPreserved(base, withMember({ fee: 5 }));
  // 确认卡没有对应显示的字段：补上也不行
  forbidden(withMember({ left: '2026-06-01' }));
});

test('确认卡：合租差异结构化列出角色、座位、起始日、新成员与每笔收款，新建的名册人员单列', async () => {
  const env = await batchEnv('share-diff');
  const v = await createProposal(env, PLUGIN, fullBatch());
  assert.deepEqual(v.createdPeople, ['Fictional Alice'], 'the same new person on two plans is listed once');
  const share = (i) => v.steps[i].diff.find((d) => d.field === 'share');
  const first = share(0);
  assert.equal(first.before, undefined, 'the share object is no longer dumped as truncated JSON');
  assert.deepEqual(
    first.share.map((c) => c.kind),
    ['role', 'seats', 'since'],
  );
  assert.deepEqual(first.share[0], { kind: 'role', after: 'owner' });
  assert.deepEqual(first.share[1], { kind: 'seats', after: 3 });
  const add = share(2).share.find((c) => c.kind === 'memberAdded');
  assert.deepEqual(
    { member: add.member, fee: add.fee, currency: add.currency, billEvery: add.billEvery, joined: add.joined, exempt: add.exempt },
    { member: 'Fictional Alice', fee: 4, currency: 'USD', billEvery: 1, joined: '2026-01-01', exempt: false },
  );
  const receipt = share(4).share.filter((c) => c.kind === 'receipt');
  assert.deepEqual(receipt, [{ kind: 'receipt', member: 'Fictional Alice', amount: 4, currency: 'USD', date: '2026-01-05', periods: ['2026-01-01'] }]);
});

test('失败的提案也计入限流：每小时 30 次失败后连正常提案也拒绝，成功提案的额度单独计', async () => {
  assert.equal(PROPOSAL_FAILURE_LIMIT, 30);
  const env = await batchEnv('fail-limit');
  for (let i = 0; i < PROPOSAL_FAILURE_LIMIT; i++)
    await rejects(createProposal(env, PLUGIN, step('update_subscription', { subscription: `ghost-${i}`, set: { notes: 'x' } })), 404, 'not_found');
  await rejects(createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { notes: 'x' } })), 429, 'rate_limited');
  // 失败记录不能被当成票据确认
  const row = await env.DB.prepare("SELECT id FROM plugin_proposals WHERE action = 'failed' LIMIT 1").first();
  await rejects(confirmProposal(env, row.id), 409, 'proposal_used');
  assert.ok(PROPOSAL_RATE_LIMIT < PROPOSAL_FAILURE_LIMIT);
});

// ---------- 一图多绑：同一快照校验、修订号守卫、查重与改挂 ----------
async function receiptsEnv(name) {
  const env = await batchEnv(name);
  const v = await createProposal(env, PLUGIN, fullBatch());
  const { results } = await confirmProposal(env, v.proposalId);
  return { env, anchors: results.slice(4).map((r) => ({ subId: r.subscriptionId, date: r.date, receiptId: r.receiptId })) };
}

test('一图多绑：收款日期不符、期初结清、代付与参与的合租都拒绝', async () => {
  const { env, anchors } = await receiptsEnv('bundle-check');
  const body = new TextEncoder().encode('%PDF-1.7\nfictional check\n');
  await rejects(storeBundledReceiptFile(env, body, 'x.pdf', [{ ...anchors[0], date: '2026-01-06' }]), 400);
  await upsert(env, 'subscriptions', 'so', {
    ...sub('so'),
    share: {
      role: 'owner',
      seats: 3,
      members: [
        {
          id: 'mo',
          name: 'Fictional Opening',
          share: 4,
          receipts: [{ id: 'ro', date: '2026-01-01', amount: 0, currency: 'USD', periods: ['2026-01-01'], opening: true }],
        },
      ],
    },
  });
  await rejects(storeBundledReceiptFile(env, body, 'x.pdf', [{ subId: 'so', date: '2026-01-01', receiptId: 'ro' }]), 400);
  await upsert(env, 'subscriptions', 'sp', {
    ...sub('sp'),
    proxy: { forName: 'Fictional', receipts: [{ id: 'rp', date: '2026-01-05', amount: 12, currency: 'USD', periods: ['2026-01-01'] }] },
  });
  await rejects(storeBundledReceiptFile(env, body, 'x.pdf', [{ subId: 'sp', date: '2026-01-05', receiptId: 'rp' }]), 400);
  await upsert(env, 'subscriptions', 'sj', {
    ...sub('sj'),
    share: {
      role: 'member',
      seats: 3,
      members: [{ id: 'mj', name: 'Fictional', share: 4, receipts: [{ id: 'rj', date: '2026-01-05', amount: 4, currency: 'USD', periods: ['2026-01-01'] }] }],
    },
  });
  await rejects(storeBundledReceiptFile(env, body, 'x.pdf', [{ subId: 'sj', date: '2026-01-05', receiptId: 'rj' }]), 400);
  assert.equal((await loadState(env, false)).files.length, 0);
});

test('一图多绑：上传对象期间账本被改，整批回滚并返回 409', async () => {
  const { env, anchors } = await receiptsEnv('bundle-rev');
  const raced = {
    ...env,
    FILES: new Proxy(env.FILES, {
      get(target, key) {
        if (key === 'put')
          return async (...args) => {
            const r = await target.put(...args);
            await upsert(env, 'subscriptions', 'sb', { ...(await loadState(env, false)).subscriptions.find((s) => s.id === 'sb'), notes: 'Fictional race' });
            return r;
          };
        const v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }),
  };
  await rejects(storeBundledReceiptFile(raced, new TextEncoder().encode('%PDF-1.7\nfictional race\n'), 'r.pdf', anchors.slice(0, 2)), 409, 'write_conflict');
  assert.equal((await loadState(env, false)).files.length, 0, 'no metadata row survives the rollback');
});

test('查重与改挂：往打包组里的同一笔收款再传同一文件不算重复；只改日期保留打包组', async () => {
  const { env, anchors } = await receiptsEnv('bundle-dup');
  const [ja, fa, jb, fb] = anchors;
  const body = new TextEncoder().encode('%PDF-1.7\nfictional same receipt\n');
  const res = await storeBundledReceiptFile(env, body, 'b.pdf', [ja, fa, jb]);
  const again = await storeFile(env, body, 'again.pdf', { subId: ja.subId, kind: 'receipt', date: ja.date, receiptId: ja.receiptId });
  assert.equal(again.dupReceipt, undefined, 'the same receipt inside the bundle is not a duplicate');
  assert.ok((await loadState(env, false)).files.every((f) => !f.dupReceipt));
  // 组外另一笔收款才算重复
  const other = await storeFile(env, body, 'other.pdf', { subId: fb.subId, kind: 'receipt', date: fb.date, receiptId: fb.receiptId });
  assert.equal(other.dupReceipt, true);
  // 改挂同一笔收款的日期：保留打包组；改挂到别的收款：离开打包组
  const grouped = res.files[0];
  const moved = await relinkFile(env, grouped.id, { subId: ja.subId, kind: 'receipt', date: '2026-01-06', receiptId: ja.receiptId });
  assert.equal(moved.receiptGroup, res.receiptGroup);
  const row = (await loadState(env, false)).files.find((f) => f.id === grouped.id);
  assert.equal(row.receiptGroup, res.receiptGroup);
  assert.equal(row.date, '2026-01-06');
  const away = await relinkFile(env, res.files[1].id, { subId: fb.subId, kind: 'receipt', date: fb.date, receiptId: fb.receiptId });
  assert.equal(away.receiptGroup, undefined);
});

const PAY = { subscription: 'sa', date: '2026-02-01', amount: 500 };
const subOf = async (env, id) => (await loadState(env, false)).subscriptions.find((s) => s.id === id);

test('安全审查回归：付款不许带重复标志；同批里内容相同的付款也不能藏进空差异', async () => {
  const env = await batchEnv('dup-pay');
  await rejects(createProposal(env, PLUGIN, step('record_payment', { ...PAY, allow_duplicate: true })), 403, 'action_forbidden');
  await rejects(createProposal(env, PLUGIN, { steps: [step('record_payment', PAY), step('record_payment', PAY)] }), 400, 'invalid_proposal');
  // 差异按出现次数算：账本里已有一笔一模一样的，再多一笔仍要列出
  const one = { date: '2026-02-01', amount: 500 };
  const d = diffSubscription(sub('sa', { payments: [one] }), sub('sa', { payments: [one, { ...one }] }), '2026-03-01');
  assert.equal(d.find((x) => x.field === 'payments').payments.length, 1);
});

test('安全审查回归：未来日期的同额付款不能重复记', async () => {
  const env = await batchEnv('future-dup');
  const pay = step('record_payment', { ...PAY, date: `${Number(todayIn().slice(0, 4)) + 1}-02-01`, amount: 12 });
  await rejects(createProposal(env, PLUGIN, { steps: [pay, pay] }), 400, 'invalid_proposal');
  await confirmProposal(env, (await createProposal(env, PLUGIN, pay)).proposalId);
  await rejects(createProposal(env, PLUGIN, pay), 400, 'invalid_proposal');
});

test('安全审查回归：付款的对应账单与实扣金额列在差异里', async () => {
  const env = await batchEnv('periods');
  await upsert(env, 'subscriptions', 'sa', sub('sa', { settlement: 'separate' }));
  const v = await createProposal(
    env,
    PLUGIN,
    step('record_payment', { ...PAY, amount: 12, periods: ['2026-02-01'], settled: { amount: 80, currency: 'CNY' } }),
  );
  const [p] = v.diff.find((x) => x.field === 'payments').payments;
  assert.deepEqual(p.periods, ['2026-02-01']);
  assert.deepEqual(p.settled, { amount: 80, currency: 'CNY' });
});

test('安全审查回归：主订阅只认精确 id，不能按名称试探', async () => {
  const env = await batchEnv('parent-id');
  const link = (parent) => createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { bundle: { parent } } }));
  await rejects(link('Fictional sb'), 404, 'not_found');
  const create = { name: 'Fictional child', start: '2026-01-01', price: 0, bundle: { parent: 'Fictional sb' } };
  await rejects(createProposal(env, PLUGIN, step('create_subscription', create)), 404, 'not_found');
});

test('安全审查回归：新成员给了周期或币种就必须给金额；只给首期金额时金额照列', async () => {
  const env = await batchEnv('member-fee');
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  const add = (extra) => createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sa', name: 'Fictional Bob', joined: '2026-01-15', ...extra }));
  await rejects(add({ bill_every: 3, first_amount: 500 }), 403, 'action_forbidden');
  await rejects(add({ fee_currency: 'USD' }), 403, 'action_forbidden');
  const c = (await add({ first_amount: 500 })).diff.find((x) => x.field === 'share').share.find((x) => x.kind === 'memberAdded');
  assert.equal(c.firstAmount, 500);
  assert.ok(c.fee != null && c.currency);
});

test('安全审查回归：既有成员的收款起点与名册关联变化都列在差异里；卡上显示不出来的字段一律不许动', async () => {
  const env = await batchEnv('member-schedule');
  const member = { id: 'm1', name: 'Fictional Bob', share: 4, fee: 4, feeCurrency: 'USD', billEvery: 1, joined: '2026-01-01' };
  const shareOf = (v) => v.diff.find((x) => x.field === 'share')?.share ?? [];
  await upsert(env, 'subscriptions', 'sa', sub('sa', { share: { role: 'owner', seats: 3, members: [member] } }));
  const moved = await createProposal(env, PLUGIN, step('set_share', { subscription: 'sa', role: 'owner', collect_from: '2026-02-15' }));
  const row = shareOf(moved).find((x) => x.kind === 'memberSchedule');
  assert.ok(row.added.includes('2026-02-15'));
  await confirmProposal(env, moved.proposalId);
  const saved = (await subOf(env, 'sa')).share.members[0];
  assert.deepEqual([...row.added].sort(), [...new Set([saved.anchor, ...(saved.restarts ?? [])])].filter(Boolean).sort());

  const share = { role: 'owner', seats: 3, since: '2026-01-01', members: [{ ...member, custom: true, restarts: ['2027-12-09'] }] };
  await upsert(env, 'subscriptions', 'sb', sub('sb', { share }));
  const follow = shareOf(await createProposal(env, PLUGIN, step('save_share_member', { subscription: 'sb', member: 'm1', follow_rule: true })));
  assert.ok(follow.some((x) => x.kind === 'memberSchedule' && x.removed.includes('2027-12-09')));
  assert.ok(follow.some((x) => x.kind === 'memberPerson'));

  const before = sub('sb', { share });
  const hidden = { ...before, share: { ...share, members: [{ ...share.members[0], firstAmount: 999 }] } };
  assert.throws(() => assertPreserved(before, hidden));
});

test('安全审查回归：提案写入的网址只收 http(s)', async () => {
  const env = await batchEnv('url-scheme');
  for (const k of ['url', 'manage_url'])
    await rejects(
      createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { [k]: 'javascript:alert(1)' } })),
      403,
      'action_forbidden',
    );
  await createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { manage_url: 'https://example.test/account' } }));
});

test('安全审查回归：付款的支付方式、拆分、对应账单与备注都列在差异里', async () => {
  const env = await batchEnv('pay-fields');
  for (const [id, name] of [
    ['card', 'Fictional Card'],
    ['wallet', 'Fictional Wallet'],
  ])
    await upsert(env, 'methods', id, { id, name, kind: 'credit', currency: 'USD' });
  const paid = async (args) =>
    (await createProposal(env, PLUGIN, step('record_payment', { ...PAY, ...args }))).diff.find((x) => x.field === 'payments').payments.at(-1);
  const p = await paid({ method: 'card', note: 'Fictional memo' });
  assert.equal(p.methodId, 'card');
  assert.equal(p.note, 'Fictional memo');
  const split = await paid({
    funding: [
      { method: 'card', amount: 300 },
      { method: 'wallet', amount: 200 },
    ],
  });
  assert.deepEqual(split.funding, [
    { methodId: 'card', amount: 300 },
    { methodId: 'wallet', amount: 200 },
  ]);
});

test('安全审查回归：新成员不能夹带退出与退款；写入的联系方式、账号、来源与备注全部列出', async () => {
  const env = await batchEnv('member-new');
  await confirmProposal(env, (await createProposal(env, PLUGIN, ownerShare('sa'))).proposalId);
  const add = (extra) =>
    createProposal(
      env,
      PLUGIN,
      step('save_share_member', { subscription: 'sa', name: 'Fictional Alice', fee: 4, fee_currency: 'USD', bill_every: 1, joined: '2026-01-10', ...extra }),
    );
  for (const extra of [{ left: '2026-03-01' }, { left: '2026-03-01', leave_refund: { amount: 999 } }, { fee_from: '2026-01-01' }, { unknown_key: 1 }])
    await rejects(add(extra), 403, 'action_forbidden');
  const shown = { contactVia: 'Telegram', contact: '@fictional', account: 'a@example.test', source: 'Fictional group', note: 'Fictional memo' };
  const v = await add({
    contact_via: 'Telegram',
    contact: '@fictional',
    account: 'a@example.test',
    source: 'Fictional group',
    note: 'Fictional memo',
    collect_day: 'joined',
  });
  const c = v.diff.find((x) => x.field === 'share').share.find((x) => x.kind === 'memberAdded');
  for (const [k, want] of Object.entries(shown)) assert.equal(c[k], want, k);
  assert.equal(c.ownDay, true);
  await confirmProposal(env, v.proposalId);
  const m = (await subOf(env, 'sa')).share.members[0];
  // 写进账本的每个字段都有对应的显示；新增字段时这里会失败，提醒把它也列上卡
  const covered = new Set([
    'id',
    'personId',
    'share',
    'custom',
    'feeHistory',
    'name',
    'fee',
    'feeCurrency',
    'billEvery',
    'joined',
    'anchor',
    ...Object.keys(shown),
  ]);
  assert.deepEqual(
    Object.keys(m).filter((k) => m[k] !== undefined && !covered.has(k)),
    [],
  );
});

test('安全审查回归：标签、权益与阶段列出具体内容；什么都不改的提案直接拒绝', async () => {
  const env = await batchEnv('detail-diff');
  await upsert(env, 'subscriptions', 'sa', sub('sa', { tags: ['old'] }));
  await rejects(createProposal(env, PLUGIN, step('update_subscription', { subscription: 'sa', set: { tags: ['old'] } })), 400, 'invalid_proposal');
  const v = await createProposal(
    env,
    PLUGIN,
    step('update_subscription', { subscription: 'sa', set: { tags: ['new'], perks: [{ name: 'Fictional perk', note: 'x' }] } }),
  );
  const field = (k) => v.diff.find((x) => x.field === k);
  assert.deepEqual([field('tags').added, field('tags').removed], [['new'], ['old']]);
  assert.equal(field('perks').added[0].name, 'Fictional perk');
  const phase = (start, patch) => ({ start, price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, ...patch });
  const base = sub('sa', { phases: [phase('2026-01-01', { end: '2026-01-31' }), phase('2026-02-01', { currency: 'EUR' })] });
  const next = { ...base, phases: [{ ...base.phases[0], methodId: 'm2' }, base.phases[1]] };
  assert.deepEqual(diffSubscription(base, next, '2026-03-01'), [
    { field: 'phases', phases: [{ start: '2026-01-01', currency: 'USD', state: 'changed', diff: [{ field: 'methodId', after: 'm2' }] }] },
  ]);
  // 最后一段镜像到顶层：同一处改动只列一次
  const mirrored = { ...base, price: 20, phases: [base.phases[0], { ...base.phases[1], price: 20 }] };
  assert.deepEqual(
    diffSubscription({ ...base, price: 10 }, mirrored, '2026-03-01').map((x) => x.field),
    ['price'],
  );
});
