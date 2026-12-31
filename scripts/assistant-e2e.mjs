// npm run test:e2e. Reuse Ego Lite, with an isolated Web origin and the same Worker fixture as npm test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { addDays, addMonths, todayIn } from '../shared/billing.ts';
import { savePayment, stopSubscription, switchPlan } from '../shared/phases.ts';
import { tool, website, withAssistant } from './assistant-fixture.mjs';

// Cover a historical stop during a parent's pause and a prepayment more than a cycle before the new phase.
function assignmentFixture() {
  const today = todayIn('UTC');
  const month = today.slice(0, 7) + '-01';
  const base = {
    id: 'family',
    name: 'Fictional Family',
    price: 10,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: addMonths(month, -3),
    status: 'active',
    tags: [],
    category: 'Test',
    methodId: 'fixture-card',
  };
  const parent = { ...base, pauses: [{ from: addMonths(month, -2), to: addDays(addMonths(month, -1), 14) }] };
  const addon = { ...base, id: 'addon', name: 'Fictional Plus', price: 5, methodId: undefined, bundle: { parentId: parent.id, follow: true } };
  const at = addDays(addMonths(month, -2), 19);
  const stopped = stopSubscription(addon, at, 'cancel', at, undefined, undefined, [parent, addon]);
  const resumed = switchPlan(stopped, month, { price: 5, currency: 'USD', cycle: base.cycle });
  const future = addMonths(month, 3);
  const plans = switchPlan({ ...base, id: 'cloud', name: 'Fictional Cloud International Premium', account: 'Family' }, future, {
    price: 15,
    currency: 'USD',
    cycle: base.cycle,
  });
  const prepaid = savePayment(plans, today, { date: today, amount: 15 }, undefined, future);
  return [parent, resumed, prepaid];
}

const exec = promisify(execFile);
await exec('ego-browser', ['skill'], { timeout: 15000 });

await withAssistant(async ({ origin, api, replies, requests }) => {
  const dir = await mkdtemp(join(tmpdir(), 'calends-assistant-'));
  let vite;
  try {
    process.env.CALENDS_LOCAL = dir;
    process.env.BASE_PATH = '';
    process.env.VITE_WORKER_ORIGIN = origin;
    vite = await createServer({
      configFile: 'app/vite.config.ts',
      envDir: false,
      cacheDir: join(dir, 'cache'),
      // Build and evaluation outputs must not hot-reload the isolated browser session.
      server: { host: '127.0.0.1', port: 0, open: false, watch: null, hmr: false },
      logLevel: 'error',
    });
    await vite.listen();
    const url = 'http://127.0.0.1:' + vite.httpServer.address().port;
    // Confirm the proxy resolves to this test ledger before opening it.
    const marker = 'fixture-' + crypto.randomUUID();
    await api('settings', 'PUT', { displayName: marker });
    assert.equal((await (await fetch(url + '/api/state')).json()).settings.displayName, marker);
    const first = addDays(todayIn('UTC'), -3);
    const target = { subscription: 'editor-a' };
    const extra = [
      ['update_subscription', { ...target, tags_mode: 'add', set: { tags: ['家庭'] } }],
      ['update_subscription', { ...target, set: { notes: 'Keep the contract' } }],
      ['batch_update_subscriptions', { targets: [{ id: 'editor-a' }, { id: 'editor-b' }], tags_mode: 'add', set: { tags: ['Team'] } }],
      ['set_share', { ...target, role: 'owner', seats: 4, since: first, rule: { fee: 5, bill_every: 1, fee_currency: 'EUR' } }],
      ['save_share_member', { ...target, id: 'member-orchid', name: 'Orchid', joined: first, account: 'Orchid demo', source: 'Club', note: 'Weekends' }],
      ['save_share_member', { ...target, member: 'member-orchid', period_dues: [{ from: first, amount: 3 }] }],
      ['record_payment', { ...target, replace: { date: first, index: 0 }, note: 'Confirmed' }],
      ['update_subscription', { ...target, set: { notes: null } }],
      ['update_settings', { visibility: { id: 'editor-a', hidden: true } }],
      ['batch_update_subscriptions', { targets: [{ id: 'editor-a' }], set: { method: 'fixture-card' } }],
    ];
    replies.push(
      tool('mobile', 'create_subscription', {
        ...website('Fictional Studio', 60),
        id: 'editor-a',
        start: first,
        contract: { start: first, term: { unit: 'year', every: 1 }, noticeDays: 12 },
        cancelLeadDays: 8,
        account: 'demo@example.test',
        tags: ['Alpha', 'Beta'],
        notes: 'Before',
        intro: { price: 6, until: addMonths(first, 1) },
        bonus: { from: addMonths(first, 11), until: addMonths(first, 12) },
        payments: [{ date: first, amount: 6, settled: { amount: 9, currency: 'AUD' }, note: 'From invoice' }],
      }),
      { reasoning_content: 'Discard this attempt' },
      { content: 'Draft ready.' },
      { reasoning_content: 'Discard this attempt' },
      tool('desktop', 'create_subscription', { ...website('Fictional Zero', 0), id: 'editor-b' }),
      { content: 'Second draft ready.' },
      tool('a', 'create_subscription', website('Fictional A', 7)),
      tool('b', 'create_subscription', website('Fictional B', 2)),
      tool('bad', 'set_status', { subscription: 'Fictional Studio', action: 'cancel' }),
      {},
      { status: 400 },
      {},
      {},
      { content: 'Retry succeeded.' },
      ...extra.flatMap(([name, args], i) => [tool('extra-' + i, name, args), { content: 'Ready for review.' }]),
      tool('previous-year', 'create_subscription', { ...website('Demo Parking', 7), start: addMonths(first, -12) }),
      tool('this-year', 'create_subscription', { ...website('Demo Parking', 7), start: first }),
      { content: 'Check the date.' },
    );
    const due = addDays(todayIn('UTC'), 10);
    const dates = {
      due,
      bonus: { from: addMonths(first, 11), until: addMonths(first, 12) },
      start: addMonths(due, -12),
      year: Number(todayIn('UTC').slice(0, 4)),
    };
    const code = `const run = ${runBrowser.toString()}; await run(...${JSON.stringify([url, assignmentFixture(), dates])});`;
    const { stdout, stderr } = await exec('ego-browser', ['nodejs', '-e', code], { timeout: 200000 }).catch((error) => {
      throw new Error([error.stdout, error.stderr, error.code].filter(Boolean).join('\n'));
    });
    const output = [stdout, stderr].join('\n');
    console.log(
      output
        .split('\n')
        .filter((line) => line.includes('PASS '))
        .join('\n'),
    );
    assert.match(output, /PASS batch assignment/);
    assert.match(output, /PASS renewal breakdown/);
    assert.deepEqual(
      requests.map((r) => !!r.tools),
      [true, true, false, true, true, true, true, true, true, true, false, true, true, true, ...Array(extra.length * 2 + 3).fill(true)],
    );
    const { subscriptions } = await api('state');
    assert.deepEqual(
      subscriptions
        .filter((s) => s.remindDays != null)
        .map((s) => [s.name, s.remindDays, s.renewal])
        .sort(),
      [
        ['Fictional Studio', 60, undefined],
        ['Fictional Zero', 0, undefined],
      ],
    );
    console.log('PASS confirmed reminders and tool-free retries, no writes for partial drafts');
  } finally {
    await vite?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Invoked by ego-browser nodejs. Keep all page actions in one temporary TaskSpace.
async function runBrowser(url, assignments, { due, start, year, bonus }) {
  const { default: assert } = await import('node:assert/strict');
  const task = await taskSpace('Calends assistant E2E ' + new URL(url).port);
  const page = task.page('p1');
  const resize = async (width, height) => {
    const metrics = (width, height, deviceScaleFactor) => page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    await metrics(width, height, 1);
    const z = await page.evaluate(() => devicePixelRatio);
    await metrics(Math.round(width * z), Math.round(height * z), 1 / z);
    await page.waitForFunction((w) => Math.abs(innerWidth - w) < 2, width);
  };
  const open = async () => {
    await page.goto(url + '/assistant');
    await page.waitForSelector('.as-composer textarea', { timeout: 40000 });
  };
  const ask = async (text) => {
    await page.fill('.as-composer textarea', text);
    await page.click('.as-send');
    await page.waitForFunction(
      (text) => {
        const turns = JSON.parse(localStorage.getItem('calends.assistant') ?? '{}').turns;
        return turns?.at(-2)?.text === text && ['done', 'error'].includes(turns.at(-1).status);
      },
      text,
      { timeout: 12000 },
    );
  };
  const state = async () => (await (await fetch(url + '/api/state')).json()).subscriptions;
  const write = async (path, method, body) => {
    const options = { method, headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) };
    const r = await fetch(url + '/api/' + path, options);
    assert.equal(r.status, 200, path + ' HTTP ' + r.status);
  };
  try {
    await resize(390, 844);
    await open();
    await page.fill('.as-input textarea', '先核对金额');
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 4000;
      canvas.height = 1;
      const png = await new Promise((resolve) => canvas.toBlob(resolve));
      const file = new File([png], 'receipt.png', { type: 'image/png' });
      const broken = new File(['invalid'], 'broken.png', { type: 'image/png' });
      for (const batch of [[file, broken, file], Array.from({ length: 7 }, () => file)]) {
        const clipboardData = new DataTransfer();
        for (const item of batch) clipboardData.items.add(item);
        document.querySelector('.as-input textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      }
    });
    await page.waitForFunction(() => document.querySelectorAll('.as-att img').length === 8 && document.body.innerText.includes('最多添加 8 张'));
    const fits = () => {
      const box = document.querySelector('.as-input').getBoundingClientRect();
      const area = document.querySelector('.as-input textarea');
      const tiles = [...document.querySelectorAll('.as-att')];
      return (
        area.value === '先核对金额' &&
        tiles.length === 8 &&
        tiles.every((tile, i) => {
          const img = tile.querySelector('img');
          const r = img.getBoundingClientRect();
          const x = tile.querySelector('.icon-btn').getBoundingClientRect();
          const prior = tiles[i - 1]?.getBoundingClientRect();
          return (
            img.naturalHeight === 1 &&
            r.width > 0 &&
            r.bottom <= area.getBoundingClientRect().top + 0.5 &&
            x.left >= r.left &&
            x.right <= box.right &&
            x.top >= box.top &&
            (!prior || prior.right <= r.left || prior.bottom <= r.top)
          );
        })
      );
    };
    await page.waitForFunction(fits);
    await page.fill('.as-input textarea', '核对金额和日期\n'.repeat(12));
    for (const [w, h] of [
      [320, 568],
      [844, 390],
    ]) {
      await resize(w, h);
      await page.waitForFunction(() => {
        const send = document.querySelector('.as-send').getBoundingClientRect();
        const dock = document.querySelector('.dock:not(.hide)');
        return dock && send.bottom <= dock.getBoundingClientRect().top && document.body.scrollWidth <= innerWidth + 1;
      });
    }
    await page.fill('.as-input textarea', '先核对金额');
    await resize(1200, 820);
    await page.waitForFunction(fits);
    await page.click('.as-att:first-child .as-att-btn');
    await page.waitForSelector('.as-lightbox');
    await page.click('[role=dialog] button[aria-label="关闭"]');
    await page.waitForFunction(() => !document.querySelector('[role=dialog]'));
    for (let i = 0; i < 8; i++) await page.click('.as-att:first-child .icon-btn');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.as-att').length), 0);
    console.log('PASS attachment paste, partial failures, limit, preview, removal and mobile/desktop layout');
    await resize(390, 844);
    await ask('请添加 Fictional Studio，提前 60 天提醒。');
    assert.match(await page.evaluate(() => document.querySelector('.as-card.pending').innerText), /提前 60 天/);
    assert.equal((await state()).length, 0);
    await page.click('loc=role:button[name="编辑后添加"]');
    await page.click('[role=dialog] button[aria-label="关闭"]');
    await page.waitForFunction(() => !document.querySelector('[role=dialog]'));
    assert.equal((await state()).length, 0);
    await page.click('loc=role:button[name="编辑后添加"]');
    await page.click('loc=role:button[name*="更多选项"]');
    await page.waitForSelector('[role=dialog] button[aria-label="提醒"]');
    assert.equal(await page.evaluate(() => document.querySelector('[role=dialog] button[aria-label="提醒"]').innerText.trim()), '提前 60 天');
    await page.click('[role=dialog] .btn.primary');
    await page.waitForFunction(() => !document.querySelector('[role=dialog]'));
    const studio = async () => (await state()).find((s) => s.id === 'editor-a');
    const edited = await studio();
    assert.equal(edited.remindDays, 60);
    assert.equal(edited.account, 'demo@example.test');
    assert.deepEqual(edited.tags, ['Alpha', 'Beta']);
    assert.equal(edited.notes, 'Before');
    assert.equal(edited.cancelLeadDays, 8);
    assert.equal(edited.intro.price, 6);
    assert.deepEqual(edited.bonus, bonus);
    assert.equal(edited.contract.noticeDays, 12);
    assert.deepEqual(edited.payments[0], { date: edited.start, amount: 6, settled: { amount: 9, currency: 'AUD' }, note: 'From invoice' });
    assert.equal(await page.evaluate(() => document.querySelectorAll('.as-card.applied').length), 1);
    console.log('PASS 390px Chinese preview, cancellation and edited confirmation');
    await write('settings', 'PUT', { language: 'en' });
    await write('prefs', 'PATCH', { theme: 'dark' });
    await resize(1200, 820);
    await open();
    assert.equal(await page.evaluate(() => document.querySelectorAll('.as-card.applied').length), 1);
    await ask('Add Fictional Zero with a same-day reminder');
    const zero = '.as-card.pending:has-text("Fictional Zero")';
    await page.waitForSelector(zero);
    assert.match(await page.evaluate(() => document.querySelectorAll('.as-card.pending').item(0).innerText), /On the due date/);
    await page.click('.as-card.pending .as-card-foot .btn.primary');
    await page.waitForFunction(() => document.querySelectorAll('.as-card.applied').length === 2);
    assert.equal((await state()).find((s) => s.name === 'Fictional Zero').remindDays, 0);
    console.log('PASS 1200px English same-day confirmation');
    await ask('Add two sites and stop Fictional Studio');
    const partial = async () => {
      await page.waitForSelector('.as-incomplete');
      assert.equal(await page.evaluate(() => document.querySelector('.as-applyall button').disabled), true);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.as-card.pending').length), 2);
      const error = await page.evaluate(() => document.querySelector('.as-incomplete').innerText);
      assert.match(error, /When did it stop/);
      assert.doesNotMatch(error, /at=null|set_status/);
      assert.doesNotMatch(await page.evaluate(() => localStorage.getItem('calends.assistant')), /Discard this attempt|Reply briefly/);
      assert.equal((await state()).length, 2);
    };
    await partial();
    await page.waitForFunction(
      async () => {
        const chats = await (await fetch('/api/assistant/chats')).json();
        return chats.some((c) => c.turns.at(-1)?.outcome?.status === 'partial');
      },
      undefined,
      { timeout: 8000 },
    );
    assert.doesNotMatch(await page.evaluate(async () => await (await fetch('/api/assistant/chats')).text()), /Discard this attempt|Reply briefly/);
    await resize(390, 844);
    await open();
    await partial();
    const placeholderFits = () => {
      const area = document.querySelector('.as-composer textarea');
      return !area.disabled && !area.value && area.scrollHeight <= area.clientHeight + 1;
    };
    await page.waitForFunction(placeholderFits, undefined, { timeout: 3000 });
    const mobileHeight = await page.evaluate(() => document.querySelector('.as-composer textarea').clientHeight);
    await resize(1200, 820);
    await page.waitForFunction(
      () => {
        const area = document.querySelector('.as-composer textarea');
        return (
          parseFloat(getComputedStyle(document.querySelector('.main')).marginLeft) > 0 && area.clientHeight <= parseFloat(getComputedStyle(area).minHeight) + 1
        );
      },
      undefined,
      { timeout: 3000 },
    );
    await resize(390, 844);
    await page.waitForFunction(
      (height) =>
        parseFloat(getComputedStyle(document.querySelector('.main')).marginLeft) === 0 &&
        document.querySelector('.as-composer textarea').clientHeight === height,
      mobileHeight,
      { timeout: 3000 },
    );
    assert.ok(await page.evaluate(placeholderFits));
    console.log('PASS failed summary preserves draft history and disables batch approval after reload');
    await ask('Try returning two blank replies');
    await page.waitForSelector('.as-error');
    assert.match(await page.evaluate(() => document.querySelector('.as-error').innerText), /retry/i);
    const retry = '.as-error-acts button';
    await page.waitForFunction(() => document.querySelector('.dock:not(.hide)'), undefined, { timeout: 5000 });
    assert.ok(
      await page.evaluate((selector) => {
        const button = document.querySelector(selector);
        const { left, top, width, height, bottom } = button.getBoundingClientRect();
        return (
          bottom <= document.querySelector('.as-composer').getBoundingClientRect().top &&
          button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
        );
      }, retry),
      'the mobile composer must not cover Retry',
    );
    await page.click(retry);
    await page.waitForFunction(() => document.querySelector('.as-session').innerText.includes('Retry succeeded.'));
    assert.equal((await state()).length, 2);
    console.log('PASS mobile retry stays above the composer and works after two blank responses');

    await write('methods/fixture-card', 'PUT', { id: 'fixture-card', name: 'Fixture', kind: 'credit', currency: 'USD', balance: 100 });
    await write('settings', 'PUT', { defaultMethodId: 'fixture-card' });
    await write('subscriptions/batch', 'POST', { subscriptions: assignments });
    const before = await state();
    assert.equal(before.length, 5);
    const reviewAssignments = async (label) => {
      await page.goto(url + '/settings');
      const selector = 'loc=role:button[name*="' + label + '"]';
      await page.waitForSelector(selector);
      await page.evaluate(
        (text) => [...document.querySelectorAll('button')].find((x) => x.innerText.includes(text))?.scrollIntoView({ block: 'center', behavior: 'instant' }),
        label,
      );
      console.log('Open assignment sheet', label);
      await page.click(selector, { timeout: 9000 });
    };
    await reviewAssignments('4 subscriptions need a payment method');
    await page.waitForSelector('.assign-history');
    const checkPhaseRows = async () => {
      const aligned = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.assign-phase')];
        const account = rows.find((row) => row.innerText.includes('Fictional Cloud International Premium'))?.querySelector('.assign-identity small');
        if (account?.innerText !== 'Family' || account.scrollWidth > account.clientWidth) return false;
        return rows.every((row) => {
          const [start, next] = row.querySelectorAll('time');
          if (!start || !next || row.scrollWidth > row.clientWidth) return false;
          const box = (el) => el.getBoundingClientRect();
          const center = (el) => box(el).top + box(el).height / 2;
          const check = row.querySelector('input');
          const amount = row.querySelector('.rv-period-r');
          const top = [...row.querySelectorAll('.ico, .assign-identity > *, .rv-period-r')];
          return (
            top.every((el) => Math.abs(center(el) - center(check)) < 1) &&
            box(start).top >= box(row.querySelector('.ico')).bottom &&
            Math.abs(center(start) - center(next)) < 1 &&
            Math.abs(box(start.parentElement).left - box(check).left) < 1 &&
            Math.abs(box(next).right - box(amount).right) < 1 &&
            box(start).right < box(next.parentElement).left
          );
        });
      });
      assert.ok(aligned, 'phase identity and amount share one line above the two edge-aligned dates');
    };
    await checkPhaseRows();
    assert.ok(
      await page.evaluate(() => {
        const title = document.querySelector('.sheet-head .ui-title-text');
        return title.innerText.includes('4 subscriptions') && title.scrollWidth <= title.clientWidth + 1;
      }),
    );
    await write('settings', 'PUT', { language: 'zh-CN' });
    await reviewAssignments('4 个订阅待补支付方式');
    await page.waitForSelector('.assign-phase');
    await checkPhaseRows();
    for (const name of ['Fictional Zero', 'Fictional Studio']) await page.click(`.assign-phase:has-text("${name}")`);
    const warned = await page.evaluate(() => {
      const notes = document.querySelectorAll('.assign-history');
      if (notes.length !== 1) return [];
      return [...document.querySelectorAll('.assign-phase')]
        .filter((el) => el.querySelector('input:checked')?.getAttribute('aria-describedby') === notes[0].id && el.querySelector('.assign-marker'))
        .map((el) => el.querySelector('.assign-identity span').innerText);
    });
    assert.deepEqual(warned.sort(), ['Fictional Cloud International Premium', 'Fictional Plus']);
    const toggleHistory = async () => {
      for (const name of warned) await page.click(`.assign-phase:has-text("${name}")`);
    };
    await toggleHistory();
    assert.equal(await page.evaluate(() => document.querySelectorAll('.assign-history, .assign-marker').length), 0);
    await toggleHistory();
    await page.waitForSelector('.assign-history');
    await page.click('[role=dialog] .btn.primary');
    await page.waitForFunction(() => !document.querySelector('[role=dialog]') && document.body.innerText.includes('2 个订阅待补支付方式'));
    const after = await state();
    assert.equal(after.length, 5);
    for (const sub of before) {
      const now = after.find((s) => s.id === sub.id);
      if (['addon', 'cloud'].includes(sub.id)) {
        assert.equal(now.phases[1].methodId, 'fixture-card');
        assert.deepEqual(now.phases[0], sub.phases[0]);
        assert.deepEqual(now.phases[1].payments, sub.phases[1].payments);
      } else assert.deepEqual(now, sub);
    }
    console.log('PASS batch assignment updates only the two selected phases and preserves payment history');

    const annual = { ...assignments[0], cycle: { unit: 'year', every: 1 }, start, pauses: undefined };
    await write('subscriptions/batch', 'POST', {
      subscriptions: [
        { ...annual, id: 'auto', name: 'Annual Auto' },
        { ...annual, id: 'manual', name: 'Annual Manual', renewal: 'manual', nextDue: due },
      ],
    });
    for (const route of ['/report', '/overview']) {
      await page.goto(url + route);
      await page.waitForSelector('.renewal-total');
      const amounts = await page.evaluate(() =>
        [...document.querySelectorAll('.renewal-breakdown dd')].map((el) => [el.innerText, Math.round(el.getBoundingClientRect().right)]),
      );
      assert.deepEqual(
        amounts.map(([value]) => value),
        ['$10.00', '$10.00', '$20.00'],
      );
      assert.equal(new Set(amounts.map(([, x]) => x)).size, 1);
    }
    await write('subscriptions/batch', 'POST', { subscriptions: [{ ...annual, id: 'past', name: 'Past Period', start: `${year - 1}-06-12` }] });
    await page.goto(url + '/calendar?month=' + (year - 1) + '-06');
    await page.click('.cal-cell[aria-label*="6月12日"]');
    await page.waitForSelector('.cal-daycard');
    assert.ok(await page.evaluate((y) => document.querySelector('.cal-daycards').innerText.includes(`${y - 1}年6月12日 – ${y}年6月11日`), year));
    console.log('PASS renewal breakdown aligns amounts across both views and shows both calendar years');

    await resize(390, 844);
    await open();
    const confirm = async (index = -1) => {
      const count = await page.evaluate(() => document.querySelectorAll('.as-card.applied').length);
      const selector = '.as-card.pending .as-card-foot .btn.primary';
      const position = await page.evaluate(
        ({ selector, index }) => {
          const buttons = [...document.querySelectorAll(selector)];
          const target = buttons.at(index);
          if (!target) throw Error('Missing confirm button');
          target.scrollIntoView({ block: 'center', behavior: 'instant' });
          return buttons.indexOf(target);
        },
        { selector, index },
      );
      console.log('Confirming draft', count + 1, position);
      await page.click('css=' + selector + ' >> nth=' + position, { timeout: 8000 });
      await page.waitForFunction((n) => document.querySelectorAll('.as-card.applied').length === n + 1, count, { timeout: 8000 });
    };
    const preview = async () =>
      page.evaluate(() => {
        const card = [...document.querySelectorAll('.as-card.pending')].at(-1);
        if (!card || card.scrollWidth > card.clientWidth + 1) throw Error('Missing or overflowing proposal');
        return card.innerText;
      });
    await ask('给 Fictional Studio 加一个家庭标签');
    assert.match(await preview(), /家庭/);
    await ask('还要把它的备注改成 Keep the contract');
    assert.match(await preview(), /Keep the contract/);
    assert.deepEqual((await studio()).tags, ['Alpha', 'Beta']);
    await confirm(-2);
    await confirm();
    assert.equal((await studio()).notes, 'Keep the contract');
    assert.ok(
      await page.evaluate(() => {
        const send = document.querySelector('.as-send');
        const box = send.getBoundingClientRect();
        return send.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      }),
      'a confirmation toast must not cover the next message',
    );
    assert.deepEqual((await studio()).tags, ['Alpha', 'Beta', '家庭']);
    console.log('PASS independent follow-up proposals preserve tags, notes and original edited fields');
    await ask('Studio 和 Zero 都追加 Team 标签');
    await page.click('.as-card.pending details:has(.as-batch-list) summary');
    const list = await page.evaluate(() => document.querySelector('.as-batch-list').innerText);
    assert.match(list, /Fictional Studio/);
    assert.match(list, /Fictional Zero/);
    assert.match(list, /Alpha, Beta, 家庭, Team/);
    await confirm();
    assert.deepEqual((await studio()).tags, ['Alpha', 'Beta', '家庭', 'Team']);
    assert.deepEqual((await state()).find((s) => s.id === 'editor-b').tags, ['Team']);
    console.log('PASS batch details and persisted per-subscription tags');
    await ask('Studio 从开始日合租，4 个座位，每月每人 5 欧元');
    assert.match(await preview(), /5/);
    await confirm();
    await ask('新增合租成员 Orchid，备注 Weekends');
    assert.match(await preview(), /Weekends/);
    await confirm();
    await ask('Orchid 首期只要收 3 欧元');
    assert.match(await preview(), /3/);
    await confirm();
    const member = (await studio()).share.members[0];
    assert.equal(member.note, 'Weekends');
    assert.deepEqual(member.periodDues, [{ from: edited.start, amount: 3 }]);
    await ask('把 Studio 第一笔付款备注改成 Confirmed');
    assert.match(await preview(), /Confirmed/);
    await confirm();
    assert.deepEqual((await studio()).payments[0], { ...edited.payments[0], note: 'Confirmed' });
    await ask('清空 Studio 订阅的备注');
    assert.match(await preview(), /清空|清除/);
    await confirm();
    assert.ok(!(await studio()).notes);
    assert.equal((await studio()).share.members[0].note, 'Weekends');
    console.log('PASS member, single-period charge, foreign payment note and clear action');
    await ask('只在公开页隐藏 Fictional Studio，保留私有记录');
    const visibility = await preview();
    assert.match(visibility, /不展示 Fictional Studio/);
    assert.doesNotMatch(visibility, /publicHidden|editor-a|visibility/);
    await confirm();
    assert.equal((await studio()).id, 'editor-a');
    const guest = await (await fetch(url + '/api/public')).json();
    assert.ok(!guest.subscriptions.some((s) => s.name === 'Fictional Studio'));
    assert.ok(guest.subscriptions.some((s) => s.name === 'Fictional Zero'));
    console.log('PASS public visibility preview and visitor response after confirmation');
    await ask('为 Studio 整个计费阶段补上付款卡');
    assert.match(await preview(), /历史扣款.*钱包余额/);
    await page.click('.as-card.pending details:has(.as-batch-list) summary');
    assert.ok(await page.evaluate(() => !!document.querySelector('.as-card.pending .as-batch-list strong svg')));
    await confirm();
    assert.equal((await studio()).methodId, 'fixture-card');
    console.log('PASS batch method history warning, marked phase and individual confirmation');
    await ask('停车位从上周开始用，注意核对年份');
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('.as-applyall')).some((x) => x.innerText.includes('Demo Parking 可能重复') && x.querySelector('button')?.disabled),
    );
    assert.equal(
      await page.evaluate(() => Array.from(document.querySelectorAll('.as-card.pending')).filter((x) => x.innerText.includes('Demo Parking')).length),
      2,
    );
    assert.ok(!(await (await fetch(url + '/api/state')).json()).subscriptions.some((s) => s.name === 'Demo Parking'));
    console.log('PASS same-account conflicting years block bulk approval without losing either draft');
  } catch (error) {
    console.error(
      'Fixture load',
      await page
        .evaluate(() => ({
          ready: document.readyState,
          root: document.querySelector('#root')?.childElementCount,
          resources: performance
            .getEntriesByType('resource')
            .slice(-4)
            .map((x) => new URL(x.name).pathname),
        }))
        .catch(() => null),
    );
    console.error('Fixture UI', await page.evaluate(() => document.body.innerText.slice(-700)).catch(() => ''));
    throw error;
  } finally {
    await task.finish({ keep: [] });
  }
}
