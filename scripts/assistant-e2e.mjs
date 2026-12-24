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
      server: { host: '127.0.0.1', port: 0, open: false },
      logLevel: 'error',
    });
    await vite.listen();
    const url = 'http://127.0.0.1:' + vite.httpServer.address().port;
    // Confirm the proxy resolves to this test ledger before opening it.
    const marker = 'fixture-' + crypto.randomUUID();
    await api('settings', 'PUT', { displayName: marker });
    assert.equal((await (await fetch(url + '/api/state')).json()).settings.displayName, marker);
    replies.push(
      tool('mobile', 'create_subscription', { ...website('Fictional Studio', 60), start: addDays(todayIn('UTC'), -3) }),
      { reasoning_content: 'Discard this attempt' },
      { content: 'Draft ready.' },
      { reasoning_content: 'Discard this attempt' },
      tool('desktop', 'create_subscription', website('Fictional Zero', 0)),
      { content: 'Second draft ready.' },
      tool('a', 'create_subscription', website('Fictional A', 7)),
      tool('b', 'create_subscription', website('Fictional B', 2)),
      tool('bad', 'set_status', { subscription: 'Fictional Studio', action: 'cancel' }),
      {},
      { status: 400 },
      {},
      {},
      { content: 'Retry succeeded.' },
    );
    const due = addDays(todayIn('UTC'), 10);
    const dates = { due, start: addMonths(due, -12), year: Number(todayIn('UTC').slice(0, 4)) };
    const code = `const run = ${runBrowser.toString()}; await run(...${JSON.stringify([url, assignmentFixture(), dates])});`;
    const { stdout, stderr } = await exec('ego-browser', ['nodejs', '-e', code], { timeout: 120000 }).catch((error) => {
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
      [true, true, false, true, true, true, true, true, true, true, false, true, true, true],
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
async function runBrowser(url, assignments, { due, start, year }) {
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
    await page.waitForSelector('.as-composer textarea', { timeout: 20000 });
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
    assert.equal((await state())[0].remindDays, 60);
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
    await page.goto(url + '/settings');
    await page.click('loc=role:button[name*="4 subscriptions need a payment method"]');
    await page.waitForSelector('.assign-history');
    const checkPhaseRows = async () => {
      const aligned = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.assign-phase')];
        const account = document.querySelector('.assign-identity small');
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
    await page.goto(url + '/settings');
    await page.click('loc=role:button[name*="4 个订阅待补支付方式"]');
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
  } catch (error) {
    console.error('Fixture UI', await page.evaluate(() => document.body.innerText.slice(-700)).catch(() => ''));
    throw error;
  } finally {
    await task.finish({ keep: [] });
  }
}
