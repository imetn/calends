import { faviconOf, isDataIcon, methodIcon } from '../shared/icon.ts';
import {
  addDays,
  addMonths,
  chargesBetween,
  convert,
  currentPhase,
  diffDays,
  effectiveStatus,
  isManual,
  isPostpaid,
  isSeparate,
  manualDue,
  nextCharge,
  phaseSubs,
  renewalDates,
  memberAboard,
  memberUnpaidFrom,
  memberCollection,
  memberBillMonths,
  priceAt,
  runwayFor,
  todayIn,
  totals,
  chargeMethodId,
  type Runway,
} from '../shared/billing.ts';
import { contractEvents } from '../shared/contract.ts';
import { resolveState } from '../shared/bundle.ts';
import { toBaseOrNaN } from '../shared/fx.ts';
import { billLabel, cnDate, money, monthLabel, relDays } from '../shared/format.ts';
import { t } from '../shared/i18n.ts';
import { channelsOf, type AppState, type PaymentMethod, type Subscription } from '../shared/types.ts';
import type { Env } from './env.ts';
import { proxyLedger } from '../shared/proxy.ts';
import { sendTo } from './channels.ts';
import { pluginChannels } from './plugins/webhook.ts';

export interface Row {
  title: string;
  /** 一行说明：纯文本、Markdown 渠道用；邮件优先用 detail */
  sub?: string;
  amount?: string;
  amountSub?: string;
  tone?: 'warn' | 'ok' | 'muted';
  /** 订阅图标：emoji、图片地址或站内路径 */
  icon?: string;
  /** 距今天数：邮件里显示成「明天」「3 天后」的标签 */
  days?: number;
  /** 邮件里标题下的那行：日期 · 支付方式；不填时用 sub */
  detail?: string;
  /** 额外提示，如「优惠结束，恢复原价」 */
  note?: string;
}

export interface Section {
  heading: string;
  rows: Row[];
  /** 合计行：月度账单的本月合计 */
  total?: { label: string; amount: string };
}

export interface Digest {
  key: string;
  kind: 'daily' | 'monthly' | 'test';
  subject: string;
  /** 邮件大标题；不填时用 subject */
  title?: string;
  intro: string;
  sections: Section[];
  /** 生成这份提醒的日期（YYYY-MM-DD），邮件页眉显示 */
  date?: string;
  /** 收件箱列表里标题后那行预览；不填时用 intro */
  preheader?: string;
  /** 概览数字：月度账单的本月预计、笔数、月均支出 */
  stats?: Array<{ label: string; value: string }>;
}

/** 订阅图标：自己填的 emoji / 图片，没有就用官网的站点图标 */
function iconOf(s: Pick<Subscription, 'icon' | 'url'>): string | undefined {
  const icon = s.icon?.trim();
  // 内嵌图片不交给通知渠道（它们只认网址或 emoji），退回官网图标
  if (icon && !isDataIcon(icon)) return icon;
  return faviconOf(s.url);
}

/** 写明校准值和之后扣掉的钱：用户刚填的余额和提醒里的数对得上 */
function balanceNote(r: Runway, m: PaymentMethod, today: string): string {
  const short = r.shortfall!;
  const left = r.beforeShortfall ?? r.current;
  const note = {
    date: cnDate(short.date),
    sub: short.sub.name,
    amount: money(short.amount, short.currency),
    left: money(left, m.currency),
  };
  if (left < 0) return t('notify.balance.subOver', note);
  // 余额已到期作废：说清楚钱是作废没的，不是扣掉的；还没到期的作废另有到期提醒，这里不提「已扣」免得对不上
  if (r.expiring && r.expiring.date < today)
    return t('notify.balance.subForfeit', { ...note, expires: cnDate(r.expiring.date), forfeit: money(r.expiring.amount, m.currency) });
  if (r.expiring && r.expiring.date < short.date) return t('notify.balance.sub', note);
  if (!m.balanceAsOf || !(r.spentSince > 0.005)) return t('notify.balance.sub', note);
  return t('notify.balance.subSince', {
    ...note,
    asOf: cnDate(m.balanceAsOf),
    calibrated: money(m.balance!, m.currency),
    spent: money(r.spentSince, m.currency),
  });
}

/** 计算 today 应发出的提醒；不产生副作用，供 cron、预览与测试共用 */
export function buildDaily(state: AppState, today: string): Digest | undefined {
  const rawById = new Map(state.subscriptions.map((s) => [s.id, s]));
  state = resolveState(state);
  const { settings, fx } = state;
  const base = settings.baseCurrency;
  const renew: Row[] = [];
  const trials: Row[] = [];
  const cancellation: Row[] = [];
  const ending: Row[] = [];
  const carpool: Row[] = [];
  const proxy: Row[] = [];
  const balance: Row[] = [];
  const contracts: Row[] = [];
  const renewHead: string[] = [];
  const trialHead: string[] = [];
  const cancelHead: string[] = [];
  const contractHead: string[] = [];
  const balanceHead: string[] = [];
  const carpoolDueHead: string[] = [];
  const carpoolSoonHead: string[] = [];
  const proxyHead: string[] = [];
  const endingHead: string[] = [];

  for (const s of state.subscriptions) {
    const raw = rawById.get(s.id) ?? s;
    const st = effectiveStatus(s, today);
    const remind = s.remindDays ?? settings.remindDays;
    // 合同续约（或到期）提醒只看合同期自己的提前天数，与扣款提醒互不影响
    const notice = Math.max(-1, ...phaseSubs(s).map((p) => p.contract?.noticeDays ?? -1));
    // 续约按续约日倒数，到期按合同最后一天倒数，与详情页的提醒日一致
    for (const e of notice < 0 ? [] : contractEvents(s, today, addDays(today, notice + 1), today)) {
      const end = e.kind === 'end';
      const day = end ? e.until : e.date;
      const d = diffDays(today, day);
      const n = e.noticeDays;
      if (n == null || !(d === n || (n > 1 && d === 1))) continue;
      contracts.push({
        title: s.name,
        sub: t(end ? 'notify.contract.endSub' : 'notify.contract.sub', { when: relDays(d), date: cnDate(day, true) }),
        amount: cnDate(day),
        tone: end ? 'muted' : undefined,
        icon: iconOf(s),
        days: d,
      });
      contractHead.push(t(end ? 'notify.contract.endHeadline' : 'notify.contract.headline', { name: s.name, when: relDays(d) }));
    }
    if (remind < 0) continue;
    if (st === 'trial' && raw.status === 'trial' && raw.trialEnd) {
      const d = diffDays(today, raw.trialEnd);
      if (d === remind || d === 1 || d === 0) {
        trials.push({
          title: s.name,
          sub: t('notify.trial.sub', { when: relDays(d), date: cnDate(raw.trialEnd), price: money(s.price, s.currency) }),
          amount: money(s.price, s.currency),
          tone: 'warn',
          icon: iconOf(s),
          days: d,
        });
        trialHead.push(t('notify.trial.headline', { name: s.name, when: relDays(d) }));
      }
    }
    // 后付费停止、暂停后还有最后一张账单，同样提醒
    const cur = currentPhase(s, today);
    const postpaid = isPostpaid(cur);
    const md = manualDue(s, today);
    if (md) {
      const d = diffDays(today, md.date);
      // 手动续订：按 remindDays 提前提醒（提前 > 1 天时前一天再提醒一次）+ 到期当天提醒一次；逾期后不反复轰炸
      if (d === remind || (remind > 1 && d === 1) || d === 0) {
        const method = state.methods.find((m) => m.id === cur.methodId);
        const price = priceAt(cur, md.date);
        const conv = cur.currency !== base ? `≈ ${money(convert(price, cur.currency, base, fx), base)}` : undefined;
        const manualTag = t('notify.renew.manualTag');
        renew.push({
          title: s.name,
          sub: [relDays(d), cnDate(md.date, true), manualTag, method?.name].filter(Boolean).join(' · '),
          amount: money(price, cur.currency),
          amountSub: conv,
          tone: d === 0 ? 'warn' : undefined,
          icon: iconOf(s),
          days: d,
          detail: [cnDate(md.date, true), manualTag, method?.name].filter(Boolean).join(' · '),
        });
        renewHead.push(
          t(d === 0 ? 'notify.renew.manualTodayHeadline' : 'notify.renew.manualHeadline', {
            name: s.name,
            when: relDays(d),
            price: money(price, cur.currency),
          }),
        );
      }
    } else if (!isManual(cur) && (st === 'active' || st === 'ending' || (postpaid && ['ended', 'terminated', 'paused'].includes(st)))) {
      const n = nextCharge(s, today);
      if (n) {
        const d = diffDays(today, n);
        if (d === remind || (remind > 1 && d === 1)) {
          const method = state.methods.find((m) => m.id === s.methodId);
          // 后付费账单按所用那一期计价
          // 分开记时按这期还没缴的部分
          const price =
            postpaid || isSeparate(cur) ? (chargesBetween(s, n, n, today).find((c) => !c.kind && !c.paidOn)?.amount ?? priceAt(s, n)) : priceAt(s, n);
          const conv = s.currency !== base ? `≈ ${money(convert(price, s.currency, base, fx), base)}` : undefined;
          const introEnds = !(s.intro && s.intro.until > n) && !!s.intro && diffDays(s.intro.until, n) < 40;
          renew.push({
            title: s.name,
            sub: [relDays(d), cnDate(n, true), method?.name, introEnds ? t('notify.renew.introEnds') : ''].filter(Boolean).join(' · '),
            amount: money(price, s.currency),
            amountSub: conv,
            icon: iconOf(s),
            days: d,
            detail: [cnDate(n, true), method?.name].filter(Boolean).join(' · '),
            note: introEnds ? t('notify.renew.introEnds') : undefined,
          });
          renewHead.push(
            t(postpaid ? 'notify.renew.billHeadline' : 'notify.renew.headline', { name: s.name, when: relDays(d), price: money(price, s.currency) }),
          );
        }
      }
    }
    if (['active', 'trial'].includes(st) && !s.end) {
      const deadline = renewalDates(s, today).cancelBy;
      if (deadline) {
        const d = diffDays(today, deadline);
        if (d === remind || (remind > 1 && d === 1) || d === 0) {
          cancellation.push({
            title: s.name,
            sub: t('core.renewal.cancelReminder', { date: cnDate(deadline, true) }),
            amount: cnDate(deadline),
            days: d,
            tone: 'warn',
            icon: iconOf(s),
          });
          cancelHead.push(t('core.renewal.cancelReminder', { date: cnDate(deadline, true) }));
        }
      }
    }
    // 与续费提醒同一口径：按订阅或全局的提前天数，提前多天时前一天再提醒一次
    if (s.end && st === 'ending') {
      const d = diffDays(today, s.end);
      if (d === remind || (remind > 1 && d === 1)) {
        ending.push({ title: s.name, sub: t('notify.ending.sub', { when: relDays(d) }), amount: cnDate(s.end), tone: 'muted', icon: iconOf(s), days: d });
        endingHead.push(t('notify.ending.headline', { name: s.name, when: relDays(d) }));
      }
    }
  }

  // 合租：成员的「已付至」快到或已过，提醒去收下一期；到期前 7 天、3 天、当天，逾期后再提醒几次
  const collect = settings.collectCurrency ?? base;
  for (const s of state.subscriptions) {
    if (s.share?.role !== 'owner' || !['active', 'ending'].includes(effectiveStatus(s, today))) continue;
    for (const m of s.share.members) {
      if (m.exempt || !memberAboard(m, today)) continue;
      const due = memberUnpaidFrom(s, m);
      // 订阅到期不续（或已经结束）时，结束日之后的下一期不存在了，不用再催收
      if ((s.end && due > s.end) || (m.left && due >= m.left)) continue;
      const d = diffDays(today, due);
      // 逾期后第 7、14 天提醒，之后每 30 天提醒一次，避免天天打扰
      if (!(d === 7 || d === 3 || d === 0 || d === -7 || d === -14 || (d < 0 && -d % 30 === 0))) continue;
      const every = memberBillMonths(s, m, due);
      const period = memberCollection(s, m, due, collect);
      // 缺汇率时显示「—」，不显示成 0
      const fee = money(toBaseOrNaN(state, period.amount, period.currency, undefined, collect), collect);
      const who = (m.contactVia && m.contact ? `${m.contactVia} ${m.contact}` : (m.contact ?? m.tg)) ?? '';
      carpool.push({
        title: `${m.name} · ${s.name}`,
        sub: `${t('notify.carpool.sub', { status: d > 0 ? t('notify.carpool.dueIn', { when: relDays(d), date: cnDate(due) }) : d === 0 ? t('notify.carpool.dueToday') : t('notify.carpool.overdue', { count: -d }), bill: billLabel(every) })}${who ? ` · ${who}` : ''}`,
        amount: fee,
        tone: d < 0 ? 'warn' : undefined,
        icon: iconOf(s),
      });
      (d <= 0 ? carpoolDueHead : carpoolSoonHead).push(t('notify.carpool.headline', { member: m.name, name: s.name }));
    }
  }

  // 代付：替人扣款当天提醒去收；扣了还没收回的，第 3、7、14、30 天各提醒一次
  for (const s of state.subscriptions) {
    if (!s.proxy) continue;
    const name = s.proxy.forName || t('notify.proxy.someone');
    const contact = s.proxy.contact ? ` · ${s.proxy.contactVia ? `${s.proxy.contactVia} ` : ''}${s.proxy.contact}` : '';
    // 与代付页同一本账：已收、已免的期不提醒
    for (const c of proxyLedger(s, today).periods.filter((p) => p.status === 'due' && p.from >= addDays(today, -45))) {
      const d = diffDays(c.from, today);
      if (![0, 3, 7, 14, 30].includes(d)) continue;
      const charged = c.due;
      const ccy = c.currency;
      proxy.push({
        title: `${name} · ${s.name}`,
        sub: `${t('notify.proxy.sub', { status: d === 0 ? t('notify.proxy.chargedToday') : t('notify.proxy.chargedAgo', { date: cnDate(c.from), count: d }) })}${contact}`,
        amount: money(charged, ccy),
        amountSub: `≈ ${money(toBaseOrNaN(state, charged, ccy, c.from, collect), collect)}`,
        tone: d > 0 ? 'warn' : undefined,
        icon: iconOf(s),
      });
      proxyHead.push(t(d === 0 ? 'notify.proxy.headlineToday' : 'notify.proxy.headlineUnpaid', { name, sub: s.name }));
    }
  }

  for (const m of state.methods) {
    const r = runwayFor(m, state, today);
    const lead = m.lowRunwayDays ?? 30;
    // 余额到期作废：和不足提醒同一组提前天数
    const left = r?.expiring && r.expiring.date >= today ? diffDays(today, r.expiring.date) : -1;
    if (r?.expiring && [lead, 14, 7, 3, 1, 0].includes(left)) {
      balance.push({
        title: m.name,
        sub: t('notify.balance.expiring', { date: cnDate(r.expiring.date), amount: money(r.expiring.amount, m.currency) }),
        amount: relDays(left),
        tone: 'warn',
        icon: methodIcon(m),
      });
      balanceHead.push(t('notify.balance.expiringHeadline', { name: m.name }));
    }
    if (!r?.shortfall) continue;
    const d = diffDays(today, r.shortfall.date);
    if (d === lead || d === 14 || d === 7 || d === 3 || d === 1 || d === 0) {
      balance.push({
        title: m.name,
        sub: balanceNote(r, m, today),
        amount: relDays(d),
        tone: 'warn',
        icon: methodIcon(m),
      });
      balanceHead.push(t('notify.balance.headline', { name: m.name }));
    }
  }

  const sections: Section[] = [
    { heading: t('notify.section.renew'), rows: renew },
    { heading: t('notify.section.trials'), rows: trials },
    { heading: t('core.renewal.cancelBy'), rows: cancellation },
    { heading: t('notify.section.contract'), rows: contracts },
    { heading: t('notify.section.balance'), rows: balance },
    { heading: t('notify.section.carpool'), rows: carpool },
    { heading: t('notify.section.proxy'), rows: proxy },
    { heading: t('notify.section.ending'), rows: ending },
  ].filter((x) => x.rows.length);
  if (!sections.length) return undefined;
  const headline = [
    ...renewHead,
    ...trialHead,
    ...cancelHead,
    ...contractHead,
    ...balanceHead,
    ...carpoolDueHead,
    ...carpoolSoonHead,
    ...proxyHead,
    ...endingHead,
  ];
  const totalRows = sections.reduce((n, s) => n + s.rows.length, 0);
  const lead = headline[0] || sections[0].rows[0]?.title || t('notify.email.kind.daily');
  const count = Math.max(headline.length, totalRows);
  const title = count <= 1 ? t('notify.daily.title', { headline: lead }) : t('notify.daily.titleMore', { headline: lead, count, more: count - 1 });
  const tot = totals(state, today);
  return {
    key: `daily:${today}`,
    kind: 'daily',
    subject: t('notify.daily.subject', { title }),
    title,
    intro: t('notify.daily.intro', { mrr: money(tot.mrr, base, { compact: true }), count: tot.activeCount }),
    sections,
    date: today,
    // 标题只放得下第一项，其余几项放进预览行
    preheader: headline.length > 1 ? headline.slice(1).join(' · ') : undefined,
  };
}

export function buildMonthly(state: AppState, today: string): Digest | undefined {
  if (!state.settings.monthlyDigest || !today.endsWith('-01')) return undefined;
  state = resolveState(state);
  const base = state.settings.baseCurrency;
  const end = addMonths(today, 1);
  // 月度账单只列我自己的订阅；代付在「代付待收」里单独提醒
  const charges = state.subscriptions
    .filter((s) => !s.proxy)
    // 分开记时已预缴的账单不再列入本月要付
    // 退款、补差、失败记录不是要付的账单，不进本月清单、笔数与合计
    .flatMap((s) => chargesBetween(s, today, end, today).filter((c) => c.date < end && !c.paidOn && !c.kind))
    .sort((a, b) => a.date.localeCompare(b.date));
  // 有一笔折算不了，本月合计就显示「—」，不把它当 0 少算
  const sum = charges.reduce((acc, c) => acc + convert(c.amount, c.currency, base, state.fx), 0);
  const tot = totals(state, today);
  const [y, m] = today.split('-').map(Number);
  const ym = today.slice(0, 7);
  const p = {
    y,
    m,
    month: monthLabel(ym, { year: false, long: true }),
    monthYear: monthLabel(ym, { long: true }),
    count: charges.length,
    sum: money(sum, base, { compact: true }),
    mrr: money(tot.mrr, base, { compact: true }),
    arr: money(tot.mrr * 12, base, { compact: true }),
  };
  return {
    key: `monthly:${today.slice(0, 7)}`,
    kind: 'monthly',
    subject: t('notify.monthly.subject', p),
    title: t('notify.monthly.title', p),
    intro: t('notify.monthly.intro', p),
    date: today,
    stats: [
      { label: t('notify.email.stat.sum'), value: p.sum },
      { label: t('notify.email.stat.count'), value: String(p.count) },
      { label: t('notify.email.stat.mrr'), value: money(tot.mrr, base, { compact: true }) },
    ],
    sections: [
      {
        heading: t('notify.section.month'),
        rows: charges.map((c) => {
          const method = state.methods.find((x) => x.id === chargeMethodId(c));
          return {
            title: c.sub.name,
            sub: cnDate(c.date, true),
            amount: money(c.amount, c.currency),
            amountSub: c.currency !== base ? `≈ ${money(convert(c.amount, c.currency, base, state.fx), base)}` : undefined,
            icon: iconOf(c.sub),
            detail: [cnDate(c.date, true), method?.name].filter(Boolean).join(' · '),
          };
        }),
        total: charges.length ? { label: t('notify.email.total'), amount: `≈ ${money(sum, base)}` } : undefined,
      },
    ],
  };
}

/** 发送占位的租约：超过这么久仍是 sending，视为上次发送中途崩溃 */
export const SEND_LEASE_MS = 10 * 60_000;

/**
 * 把一份提醒发到所有开着的渠道（或只发 only 指定的那一个）。
 * 任一渠道成功即完成，不重复补发；全部失败持久化原提醒，在之后的整点最多补发 3 次。
 */
export async function sendDigest(
  env: Env,
  state: AppState,
  d: Digest,
  opts: { force?: boolean; only?: string; now?: number } = {},
): Promise<{ sent: boolean; reason?: string; results?: Array<{ channel: string; ok: boolean; error?: string }> }> {
  const core = channelsOf(state.settings).filter((c) => (opts.only ? c.id === opts.only : c.enabled));
  // 插件的声明式 Webhook 渠道不在 settings.channels 里：另外列出，没有启用的插件渠道时为空，发送流程与原来完全一样
  const plugins = !opts.only || opts.only.startsWith('plugin:') ? await pluginChannels(env, opts.only) : [];
  const targets = [
    ...core.map((c) => ({ name: c.name, kind: c.kind, send: () => sendTo(env, c, d) })),
    ...plugins.map((c) => ({ name: c.name, kind: 'plugin', send: () => c.send(d) })),
  ];
  if (!targets.length) return { sent: false, reason: opts.only ? t('notify.send.noChannel') : t('notify.send.noneEnabled') };
  const now = opts.now ?? Date.now();
  if (!opts.force) {
    // 原子占位：新提醒或到期的失败重试只有一个任务能取得发送权。
    // 占位带租约（retry_at = 现在 + SEND_LEASE_MS）：发送中途崩溃留下的 sending 过了租约可再被取走，不会永远卡住。
    const claim = await env.DB.prepare(
      `INSERT INTO notify_log (dedupe_key, kind, subject, status, digest, attempts, retry_at)
       VALUES (?1, ?2, ?3, 'sending', ?4, 1, ?6)
       ON CONFLICT(dedupe_key) DO UPDATE SET status = 'sending', attempts = notify_log.attempts + 1, retry_at = ?6
       WHERE notify_log.status IN ('failed', 'sending') AND notify_log.attempts < 4 AND notify_log.retry_at <= ?5`,
    )
      .bind(d.key, d.kind, d.subject, JSON.stringify(d), now, now + SEND_LEASE_MS)
      .run();
    if (!claim.meta.changes) return { sent: false, reason: t('notify.send.alreadySent') };
  }
  const results = await Promise.all(
    targets.map(async (c) => {
      try {
        await c.send();
        return { channel: c.name, ok: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error('[notify]', c.kind, error);
        return { channel: c.name, ok: false, error };
      }
    }),
  );
  const okCount = results.filter((r) => r.ok).length;
  const status = okCount === results.length ? 'sent' : okCount ? `partial ${okCount}/${results.length}` : 'failed';
  if (!okCount) {
    if (!opts.force) {
      const retryAt = (Math.floor(now / 3_600_000) + 1) * 3_600_000;
      await env.DB.prepare("UPDATE notify_log SET status = 'failed', retry_at = ?2, error = ?3 WHERE dedupe_key = ?1")
        .bind(d.key, retryAt, results.map((r) => r.error).join('; '))
        .run();
    }
    return {
      sent: false,
      reason: results.map((r) => t('notify.send.failure', { channel: r.channel, error: r.error })).join(t('notify.send.failureSep')),
      results,
    };
  }
  await env.DB.prepare(
    "INSERT INTO notify_log (dedupe_key, kind, subject, status) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(dedupe_key) DO UPDATE SET status = excluded.status, sent_at = datetime('now'), retry_at = NULL, error = NULL",
  )
    .bind(opts.force ? `${d.key}:${Date.now()}` : d.key, d.kind, d.subject, status)
    .run();
  return { sent: true, results };
}

function localHour(tz: string, now = Date.now()): number {
  try {
    return Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date(now)));
  } catch {
    return new Date(now).getUTCHours();
  }
}

export async function runScheduled(env: Env, state: AppState, now = Date.now()): Promise<string[]> {
  const log: string[] = [];
  // 重试使用原提醒快照，跨日后也保留原日期与去重键。
  // 含租约已过的 sending（上次发送中途崩溃）；旧版留下的 sending 没有 retry_at，不会被取到
  const pending = await env.DB.prepare("SELECT digest FROM notify_log WHERE status IN ('failed', 'sending') AND attempts < 4 AND retry_at <= ?1")
    .bind(now)
    .all<{ digest: string }>();
  for (const row of pending.results) {
    const d: Digest = JSON.parse(row.digest);
    const r = await sendDigest(env, state, d, { now });
    log.push(`${d.key}: ${r.sent ? 'sent' : r.reason}`);
  }
  const today = todayIn(state.settings.timezone, now);
  // 每 15 分钟运行：当地整点到达后的首轮发出；延迟任务允许当天补发，去重键保证每日一次。
  if (localHour(state.settings.timezone, now) < state.settings.notifyHour) return log;
  for (const d of [buildMonthly(state, today), buildDaily(state, today)]) {
    if (!d) continue;
    const r = await sendDigest(env, state, d, { now });
    log.push(`${d.key}: ${r.sent ? 'sent' : r.reason}`);
  }
  return log;
}
