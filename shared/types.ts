import type { FileMeta } from './files.ts';
import type { Prefs } from './prefs.ts';
// 前端与 Worker 共用的数据模型。日期一律用 'YYYY-MM-DD' 字符串，按「日」计算，避免时区漂移。
import { t } from './i18n.ts';
import type { Category } from './categories.ts';

export type CycleUnit = 'day' | 'week' | 'month' | 'year';

export interface Cycle {
  unit: CycleUnit | 'lifetime';
  every: number;
}

export type SubStatus = 'active' | 'trial' | 'paused' | 'cancelled' | 'terminated';

/** 一笔实际发生的钱。amount 是订阅币种的金额（退款为负）；settled 是卡上实际扣的币种和金额（不同时才填） */
export interface Stop {
  kind: 'cancel' | 'terminate';
  date: string;
  /** 原已付服务期最后一天（含），停止之后的天数为已付未用 */
  paidThrough: string;
  /** 暂停中停用时的暂停日：从这天起没有扣款，已付期也算到暂停前 */
  pausedAt?: string;
  reason?: string;
}

export interface Payment {
  /** 缺省同所属阶段币种；写了也必须等于阶段币种（新写入校验），卡上实扣、实退的其他币种使用 settled */
  currency?: string;
  date: string;
  amount: number;
  note?: string;
  /** 缺省为正常扣款；refund 退款、adjust 补差（升级补差价等）、failed 扣款失败（不计入支出） */
  kind?: 'refund' | 'adjust' | 'failed';
  settled?: { amount: number; currency: string };
  /** 这一笔单独用的支付方式；缺省为所属阶段的支付方式（偶尔换卡扣了一次时填） */
  methodId?: string;
  /** 三跳扣款链路中的中间转发通道（如 国区 App Store → 微信支付 → 招行卡 中的微信支付）；需与 methodId、fundingMethodId 同时存在 */
  viaMethodId?: string;
  /** 当 methodId 为中间通道（App Store / Apple Pay / 微信 / PayPal 等）时，这一笔实际扣款的最终资金来源；缺省随阶段路由 */
  fundingMethodId?: string;
  /** 资金拆分：一笔订单由多个来源合付（PayPal 168.05 + 余额 10.75）；金额为订阅币种，合计等于 amount；有它时不填 methodId */
  funding?: FundingPart[];
  /** 提前续费结清的那一期原到期日：下次扣款日因此顺延一期，删除这笔时据此恢复；记账时自动写入 */
  serviceDate?: string;
  /** 账单与缴费分开记时：这笔缴费结清的账单（账单扣款日）；缺省或有余额时按最早未缴的账单依次抵扣。只用于普通缴费 */
  periods?: string[];
}

export interface FundingPart {
  methodId: string;
  amount: number;
}

/** 转让收付：二手买入时付给原主、卖出时收到的实际现金（正数），不是服务商扣款 */
export interface Transfer {
  kind: 'buy' | 'sell';
  date: string;
  amount: number;
  currency: string;
  note?: string;
}

/** 附带权益：挂在订阅顶层的纯描述项，不参与计费；不填时间字段即跟随主订阅生命周期 */
export interface Perk {
  id: string;
  name: string;
  /** 可选图标：站内路径、网址、上传图片 data URL 或 emoji；缺省渲染默认标签图标 */
  icon?: string;
  /** 可选自定义生效日 YYYY-MM-DD */
  from?: string;
  /** 可选自定义到期日 YYYY-MM-DD（含） */
  until?: string;
  /** 可选自定义周期展示（如年付主订阅的每月配额），一期不做按期自动重置 */
  cycle?: Cycle;
  /** 轻状态：一次性权益手动勾选，或一键开通关联订阅后自动标 true */
  used?: boolean;
  /** 由该资格开通出的关联子订阅 ID（读时容错：子卡被删后保留已使用但不可跳转） */
  linkedSubId?: string;
  note?: string;
}

/** 转卖回血实收流水：真实收到第三方现金，写入时固化存于承担成本的归属订阅 */
export interface Resale {
  id: string;
  /** 实际收款日 YYYY-MM-DD（决定现金月份与历史汇率，不用于反推归属） */
  date: string;
  /** 可选：权益所属日 YYYY-MM-DD（跨年迟收等场景下记录来源期，不参与汇率与现金月份） */
  forDate?: string;
  /** 严格有限正数 */
  amount: number;
  currency: string;
  /** 必存名称快照（删除权益或子订阅后历史仍可读） */
  item: string;
  /** 来源为本订阅的某条 Perk（与 subId 严格互斥） */
  perkId?: string;
  /** 来源为某条免费附赠子订阅（与 perkId 严格互斥） */
  subId?: string;
  note?: string;
}

export interface PricePoint {
  /** 自该日起生效 */
  from: string;
  amount: number;
}

/** 支付路由变更点：像 priceHistory 一样记录某日起换绑卡或换扣款方式，确保历史扣款统计不被改乱 */
export interface PaymentRoutePoint {
  /** 自该日起生效（含当天）YYYY-MM-DD */
  from: string;
  methodId?: string;
  viaMethodId?: string;
  fundingMethodId?: string;
}

export interface MemberFeePoint {
  /** 按保存时汇率折算的订阅每期份额，供按日期的净成本计算 */
  share?: number;
  from: string;
  fee: number;
  currency: string;
  billEvery: number;
}

export interface ShareMember {
  id: string;
  /** 关联的人（people 名册）；有则以那个人的称呼、联系方式为准，下面的 name、contact 是镜像副本，老数据只有副本 */
  personId?: string;
  name: string;
  /** 每期应付金额，币种同订阅 */
  share: number;
  /** 联系方式：渠道（Telegram、微信、邮箱…）+ 账号 / ID */
  contactVia?: string;
  contact?: string;
  /** 旧字段：早期单独记的 Telegram，读取时当作 contactVia = Telegram */
  tg?: string;
  /** 来源：从哪个群 / 渠道来的 */
  source?: string;
  /** 此人在这辆车上的账号：邮箱、手机号、用户名或 ID 等任意文本；不随人员资料同步 */
  account?: string;
  /** 不分摊：占一个位置但不交钱（比如自己的另一个账号、家人） */
  exempt?: boolean;
  /** 自定义收费：不跟随车的收款规则（周期、金额由成员自己的收费标准决定） */
  custom?: boolean;
  /** 每次收多少（按收费周期），币种默认人民币；每期份额 share 由它按汇率换算得出 */
  fee?: number;
  feeCurrency?: string;
  /** 生效日收费历史；覆盖起点决定整期标准，历史实收不变 */
  feeHistory?: MemberFeePoint[];
  /** 收费周期（月）：1 按月、3 按季、6 按半年、12 按年；旧数据缺省沿用订阅周期折算月数 */
  billEvery?: number;
  /** 中途加入首期：缺省按天折算，仅首期按合租收款起点对齐 */
  firstPeriod?: 'prorate' | 'full' | 'free';
  /** 首期应收自定义金额（收费币种）；缺省按 firstPeriod 计算 */
  firstAmount?: number;
  /** 单独定价的期（期起始日 → 应收，收费币种），比如对齐车的节奏时截短的那期仍收整期；优先于首期方式与按天折算 */
  periodDues?: { from: string; amount: number }[];
  /** 收款节奏重新起算的日子：这天起新的一期，之前那期截到前一天（按天折算） */
  restarts?: string[];
  /** 加入期对齐用的收款基准日：车改过收款日后，已有成员留着原来的基准，历史各期不重切（缺省用车的基准日） */
  anchor?: string;
  /** 收款：每笔写明抵扣哪几期（各期起始日），期可以不连续 */
  receipts?: Receipt[];
  /** 免收：这几期不再收 */
  waivers?: Waiver[];
  note?: string;
  /** 加入日；缺省为开始合租那天 */
  joined?: string;
  /** 退出日：之后不再占座、不再计应收，历史收款保留 */
  left?: string;
  /** 下车时实际退还的金额（正数）；缺省不退，原收款与覆盖期不变 */
  leaveRefund?: LeaveRefund;
}

export interface LeaveRefund {
  date: string;
  amount: number;
  currency: string;
  note?: string;
}

/**
 * 一笔收款：收到多少钱、抵扣哪几期。合租的期用起始日标识，代付的期用扣款日标识。
 * 期可以不连续（收了第 1、3、5 期），也可以是还没到期的期（提前收）；金额按各期应收的比例分摊
 */
export interface Receipt {
  id: string;
  /** 收到的日期，按当天汇率折算 */
  date: string;
  amount: number;
  currency: string;
  periods: string[];
  note?: string;
  /** 期初结清：开始记账之前就已收清，金额不详；这几期算结清，但不计入收到的钱 */
  opening?: boolean;
}

/** 免收：这几期不再收，既不算欠款，也不算收到钱 */
export interface Waiver {
  id: string;
  date: string;
  periods: string[];
  note?: string;
}

/** 一辆车默认怎么收：每几个月收一次、每次收多少 */
export interface CarRule {
  billEvery: number;
  fee: number;
  currency: string;
}

export interface Share {
  /** owner = 我发起合租，代付全款向他人收钱；member = 我加入合租，price 记录的是我的那份 */
  role: 'owner' | 'member';
  seats: number;
  members: ShareMember[];
  /** member 时：付给谁 */
  ownerName?: string;
  /** 开始合租的日期：从这天起统计我付了多少、收回多少 */
  since?: string;
  /** 统一收款起点；缺省依次取 since、最早收款覆盖起点、订阅开始日 */
  collectFrom?: string;
  /** 车的收款规则：跟随车的成员按这个周期和金额收；缺省时取成员里最常见的收费标准 */
  rule?: CarRule;
}

/** 代付某一期卡上的实际扣款：卡按自己的币种结算时与订阅价不同（订阅 JPY、Bybit 卡扣 USD）；没记的按订阅价 */
export interface ProxyCharge {
  /** 扣款日，即这一期的标识 */
  charge: string;
  amount?: number;
  currency?: string;
  note?: string;
}

/** 代付：替别人付的订阅。钱从我的卡上扣，但不算我的支出，每期向对方收回 */
export interface Proxy {
  /** 关联的人（people 名册）；forName、contact 是镜像副本，老数据只有副本 */
  personId?: string;
  /** 替谁付 */
  forName: string;
  /** 对方的联系方式：渠道 + 账号，与合租成员一致 */
  contactVia?: string;
  contact?: string;
  /** 一句话备注，如「同事，月底转账」 */
  note?: string;
  /** 收回的钱：每笔写明抵扣哪几期（扣款日） */
  receipts?: Receipt[];
  /** 免收：这几期不再向对方收 */
  waivers?: Waiver[];
  /** 各期卡上的实际扣款 */
  charged?: ProxyCharge[];
}

/** 业务数据的一个指标：名称、单位都由用户自由填写，不内置清单 */
export interface Meter {
  id: string;
  /** 电量、里程、出站流量…… */
  name: string;
  /** 度、km、GB、次、升……；可为空字符串 */
  unit: string;
  /** 缺省为本期用量（直接填这一期用了多少）；reading 为累计读数（里程表、电表读数），本期用量 = 本次 − 上次 */
  kind?: 'reading';
  /** 关联别的订阅的指标：数值只存在来源订阅上，这里不存；名称、单位、类型是快照，显示以来源为准（meterView） */
  link?: { subId: string; meterId: string };
}

/** 业务数据的一条记录：某个账期 / 记录日各指标的数值，可只填部分指标；与付款分开存 */
export interface Reading {
  id: string;
  /** 账期或记录日 YYYY-MM-DD */
  date: string;
  /** meterId → 数值 */
  values: Record<string, number>;
  note?: string;
  /** 只出现在 meterView 的只读副本里：累计读数在这条重新起算，这条本身没有用量。不写入账本 */
  base?: boolean;
}

/** 头像底色：只存色名，显示时按主题取色 */
export const PERSON_COLORS = ['blue', 'green', 'orange', 'pink', 'purple', 'teal', 'indigo', 'red'] as const;
export type PersonColor = (typeof PERSON_COLORS)[number];
/** 色盘自选的颜色：#rrggbb（小写） */
export type CustomColor = `#${string}`;

/** 名册里的一个人：同一位朋友在多个合租、代付里只记一次，改联系方式处处生效 */
export interface Person {
  id: string;
  name: string;
  contactVia?: string;
  contact?: string;
  note?: string;
  color?: PersonColor | CustomColor;
  /** Private PNG/WebP data URL, square, at most 128px and 64 KiB. */
  avatar?: string;
  createdAt?: string;
}

/** 阶段内续费规则；历史项的 from 是实际扣款规则的生效日。 */
export interface RenewalRule {
  from: string;
  chargeLeadDays: number;
  cancelLeadDays: number;
}

/**
 * 合同期：与付费周期分开的签约期限（如年险月付）。只用于展示与续约提醒，不影响扣款。
 * start 是首个合同期的开始日（绝对日期，换套餐沿用）；期满按同一期限续约，renew 为 'none' 时期满即到期。
 * noticeDays：续约（或到期）前几天提醒，缺省不提醒；与扣款提醒的 remindDays 互不影响。
 */
export interface Contract {
  start: string;
  term: Cycle;
  renew?: 'none';
  noticeDays?: number;
}

export interface RenewalRules {
  /** 随阶段走的合同期 */
  contract?: Contract;
  /** 手动续订：缺省为自动续订；为 'manual' 时到期后不自动推进周期或生成未付扣款，需显式手动续费推进（买断、后付费、账单与缴费分开记不适用）。 */
  renewal?: 'manual';
  chargeLeadDays?: number;
  cancelLeadDays?: number;
  renewalHistory?: RenewalRule[];
  /** 旧 expires 的服务边界偏移，保留原扣款锚点。 */
  renewalOffsetDays?: number;
}

/**
 * 关联到主订阅（如 Google AI Ultra 附赠 YouTube Premium、主方案的半价加购）。
 * follow 缺省或为 true 时跟随主订阅的可用期（免费时显示周期也随主订阅）；follow 为 false 为独立周期，只保留归属关系。
 * 仅一层：主订阅本身不能再关联别的订阅，也不能是代付。
 */
export interface BundleLink {
  parentId: string;
  /** 是否跟随主订阅：缺省 / true 为跟随，false 为独立周期 */
  follow?: boolean;
}

/**
 * 派生自父订阅的只读可用区间（不含父订阅身份，可安全用于内存解析与隐藏父订阅时的公开投影；私有写入禁止携带）。
 */
export interface ParentAvailability {
  /** 父订阅有效覆盖日并集 [from, to]（两端含；to 缺省表示持续有效） */
  spans: Array<{ from: string; to?: string }>;
  /** 父订阅暂停区间 [from, to)（含 Stop.pausedAt 与当前生效的暂停，to 缺省表示暂停至今） */
  pauses: Array<{ from: string; to?: string }>;
  /** 父订阅在未知日期已停用 */
  undatedStop?: 'cancel' | 'terminate';
  /** 父订阅试用区间 [from, until) */
  trial?: { from: string; until: string };
  /** 父订阅整体结束原因（用于详情提示与提醒去重，不伪造子订阅的 Stop 记录） */
  ended?:
    { kind: 'stop'; date: string; stopKind: 'cancel' | 'terminate' } | { kind: 'end'; date: string } | { kind: 'undated'; stopKind: 'cancel' | 'terminate' };
  /** 父订阅各阶段的周期区间（免费跟随权益按查询日取显示周期） */
  cycles: Array<{ from: string; to?: string; cycle: Cycle }>;
}

/** 订阅的一个阶段：区域、币种、价格、周期、支付方式在阶段内不变（阶段内调价用 priceHistory） */
export interface Phase extends RenewalRules {
  start: string;
  /** 计费起点，有流水时也是向前补算的截止边界；缺省使用 start */
  billingStart?: string;
  /** 最后服务日（含）；缺省为下一阶段开始前一天，最后一段取订阅的 end */
  end?: string;
  stop?: Stop;
  price: number;
  currency: string;
  cycle: Cycle;
  /** 付费方式：缺省为先付费；postpaid 为后付费，每期结束时按刚用完的那一期出账单 */
  billing?: 'postpaid';
  methodId?: string;
  /** 三跳扣款链路中的中间转发通道（如 国区 App Store → 微信支付 → 零钱通/招行卡 中的微信支付） */
  viaMethodId?: string;
  /** 当 methodId 为中间通道（App Store / Apple Pay / 微信 / PayPal 等）时，实际兜底或扣款的最终资金来源 */
  fundingMethodId?: string;
  /** 支付路由按生效日历史：换绑资金卡时按日期切分，不拆阶段、不改乱历史统计 */
  paymentHistory?: PaymentRoutePoint[];
  region?: string;
  priceHistory?: PricePoint[];
  intro?: { price: number; until: string };
  /** 赠送时长（如买一年送一年）：[from, until) 期间不扣款，之后从 until 起重新按周期扣 */
  bonus?: { from: string; until: string };
  payments?: Payment[];
  nextDue?: string;
  note?: string;
  /** 只是打算（比如到期后可能改年付），还没确定；照常计入预测，界面上标「计划」，可一键确认或取消 */
  planned?: boolean;
  /** 关联到主订阅（附赠或加购） */
  bundle?: BundleLink;
  /** 仅用于隐藏父订阅后的公开投影：标记此阶段为附赠免费权益，不推算 0 元扣款；不写入私有账本 */
  included?: true;
  /** 仅用于只读视图或隐藏父订阅后的公开投影：父订阅可用期；不写入私有账本 */
  bundleAvail?: ParentAvailability;
}

export interface Subscription extends RenewalRules {
  id: string;
  name: string;
  icon?: string; // emoji 或图片 URL
  url?: string;
  /** 管理页：家庭组成员、账单、续费设置所在的页面（如 Spotify Family、1Password People） */
  manageUrl?: string;
  category: string;
  tags: string[];
  price: number;
  currency: string;
  cycle: Cycle;
  /** 付费方式：缺省为先付费；postpaid 为后付费。有阶段时镜像最后一个阶段 */
  billing?: 'postpaid';
  /** 账单与缴费分开记：账单按周期生成，缴费单独记并分配到各期（合并、拆分、逾期、预缴）；缺省为出账即扣款 */
  settlement?: 'separate';
  /** 分开记时开始追踪的账单日：此前的账单视为已缴；缺省按最早一笔缴费推算 */
  settledBefore?: string;
  start: string;
  /** Import boundary: do not infer older charges without actual payment records. */
  estimateFrom?: string;
  /** 计费起点，有流水时也是向前补算的截止边界；缺省使用 start */
  billingStart?: string;
  /** 最后服务日（含当天）：次日结束，不再产生预测扣款 */
  end?: string;
  stop?: Stop;
  status: SubStatus;
  /** 首个付费日；前一天为试用最后一天 */
  trialEnd?: string;
  pausedAt?: string;
  /** 已结束的暂停：from（暂停日）起、to（恢复日）前不推算扣款；实际扣款记录不受影响 */
  pauses?: Array<{ from: string; to: string }>;
  methodId?: string;
  /** 三跳扣款链路中的中间转发通道；有阶段时镜像最后一个阶段 */
  viaMethodId?: string;
  /** 当 methodId 为中间通道时，实际兜底或扣款的最终资金来源；有阶段时镜像最后一个阶段 */
  fundingMethodId?: string;
  /** 支付路由按生效日历史；无阶段时存在顶层，有阶段时存在各阶段里 */
  paymentHistory?: PaymentRoutePoint[];
  /** App Store 区域等，例如 TR、NG */
  region?: string;
  share?: Share;
  /** 代付：有则不计入我的支出，单独记账 */
  proxy?: Proxy;
  /** 提前几天提醒；空则用全局设置，-1 关闭 */
  remindDays?: number;
  /** 服务到期日（如域名）；与扣款日不同，自动续费可能提前若干天扣款 */
  expires?: string;
  /** 由阶段展开时带上：这一段只是计划 */
  planned?: boolean;
  priceHistory?: PricePoint[];
  /**
   * 历程：换区、换套餐、断更后续订。存在时按阶段计费，顶层的价格/币种/周期/支付方式镜像最后一个阶段。
   * 阶段之间有空档即为断更。
   */
  phases?: Phase[];
  /** 域名类订阅：已上线的项目可在公开页显示真实域名，默认打码 */
  showOnPublic?: boolean;
  /** 实际扣款记录：有则以此为准（一次付多年、提前续费、促销价都能准确记录） */
  payments?: Payment[];
  /** 转让收付（二手买入、卖出）；计入生命周期净成本与现金流，不计入 MRR、预测与扣款统计。公开页不下发 */
  transfers?: Transfer[];
  /** 附带权益（配额、折扣资格、基础服务权益等，纯描述不计费）；私密，公开页不下发 */
  perks?: Perk[];
  /** 转卖回血实收流水（冲减本订阅净成本，支持负净成本即净赚）；私密，公开页不下发 */
  resales?: Resale[];
  /** 下次扣款日：之后的扣款从这一天按周期推算 */
  nextDue?: string;
  /** 首期优惠：until 之前的扣款按优惠价，例如首年 5 折 */
  intro?: { price: number; until: string };
  /** 赠送时长（如买一年送一年）：[from, until) 期间不扣款，之后从 until 起重新按周期扣 */
  bonus?: { from: string; until: string };
  /** 关联到主订阅（附赠或加购）；有阶段时镜像最后一个阶段 */
  bundle?: BundleLink;
  /** 仅用于隐藏父订阅后的公开投影：标记为附赠免费权益；不写入私有账本 */
  included?: true;
  /** 仅用于只读视图或隐藏父订阅后的公开投影：父订阅可用期；不写入私有账本 */
  bundleAvail?: ParentAvailability;
  /** 业务数据：自定义指标与按期记录（用电、里程、流量……）；私密，公开页不下发。派生计算见 shared/meters.ts */
  meters?: Meter[];
  readings?: Reading[];
  /** 登录账号：邮箱、手机号或用户名（通信类就是手机号）。公开页不下发 */
  account?: string;
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type MethodKind =
  | 'debit'
  | 'credit'
  | 'alipay'
  | 'wechat'
  | 'paypal'
  | 'applepay' // Apple Pay 纯扣款通道，背后刷绑定的卡
  | 'appstore' // App Store 账号（可有礼品卡余额，也可绑卡）
  | 'googleplay' // Google Play 账号（可有余额，也可绑卡）
  | 'giftcard'
  | 'prepaid' // 商家账户余额：先充值，扣费从余额里走（如 Uzuma）
  | 'phone' // 手机话费余额，如 SMART Load
  | 'crypto'
  | 'other';

export type CardNetwork = 'visa' | 'mastercard' | 'unionpay' | 'jcb' | 'american-express' | 'discover' | 'diners' | 'maestro';

/** 资金池性质：'stored' 储值/生息余额池（参与余额续航预警）；'credit' 信用/后付额度池（只计月账单压力，不算余额耗尽） */
export type PoolRole = 'stored' | 'credit';

export interface PaymentMethod {
  id: string;
  name: string;
  kind: MethodKind;
  currency: string;
  /** 余额类账户才有：asOf 当天的余额 */
  balance?: number;
  balanceAsOf?: string;
  /** 余额到期日（含当天）：之后剩下的余额作废，如话费余额；早于校准日的视为已失效不再计 */
  balanceExpires?: string;
  last4?: string;
  color?: string;
  region?: string;
  notes?: string;
  /** 低于多少天续航时提醒 */
  lowRunwayDays?: number;
  /** 返现 / 积分比例（%） */
  cashback?: number;
  /** 旧字段：早期写死的品牌标识，现只认 App Store、PayPal、支付宝、微信支付这类平台 */
  brand?: string;
  /** 自定义 logo：图片链接，或上传后的 data URL；优先于银行图标 */
  logo?: string;
  /** logo 是横向字标（如 BYBIT、SMART），卡面上按宽版显示 */
  logoWide?: boolean;
  /** 钱包里的排列顺序，越小越靠前；缺省排在最后 */
  order?: number;
  /** 银行图标（public/banks 下的文件名）；缺省时按名称自动识别 */
  bank?: string;
  /** 卡组织：Visa、Mastercard、银联等 */
  network?: CardNetwork;
  /** 手机号（手机话费类）：只在后台显示，公开页不下发 */
  phone?: string;
  /** 官网或充值页（如商家余额的充值入口） */
  url?: string;
  /** 充值记录：充进多少（账户币种），以及实际花了多少（如买礼品卡的人民币成本） */
  topUps?: TopUp[];
  /**
   * 归属母钱包 ID（表达「内部子资金池」归属，如 微信零钱 / 零钱通 / 分付 归属微信支付，支付宝余额 / 余额宝 / 花呗 归属支付宝）。
   * 外部独立银行卡与虚拟卡不设此字段；仅允许 1 层嵌套；公开页不下发。
   */
  parentId?: string;
  /**
   * 资金池角色（缺省按 kind 推导：credit 视为 'credit'，其余可持余额类型为 'stored'）。
   * 用于区分储值余额池（如零钱、零钱通、余额宝）与信用额度池（如花呗、分付）；公开页不下发。
   */
  poolRole?: PoolRole;
  /**
   * 通道或子池的默认下一跳资金来源：
   * - 顶层通道（App Store / 微信 / 支付宝等）用于新建订阅预填与自有余额溢出兜底；
   * - 钱包子资金池（如零钱 → 零钱通 → 银行卡）用于余额不足时的瀑布流顺延兜底。
   * 只能指向已存在的支付方式，不能指自己、不能指回母钱包、不能成环；公开页不下发。
   */
  defaultFundingId?: string;
  /**
   * 自有余额不足时的扣款策略（同时设有余额与下一跳兜底源时生效）：
   * 缺省 / 'split' 先扣光余额、差额转下一跳（App Store / PayPal 常见）；
   * 'whole' 余额不足该笔时余额不动、整笔金额走下一跳（微信零钱 / 支付宝余额免密常见）。
   */
  balanceShortfallMode?: 'split' | 'whole';
}

export interface TopUp {
  date: string;
  amount: number;
  cost?: number;
  costCurrency?: string;
  note?: string;
}

export type ChannelKind = 'email' | 'telegram' | 'lark' | 'dingtalk' | 'wecom' | 'bark' | 'ntfy' | 'serverchan' | 'discord' | 'slack' | 'webhook';

/** 一个通知渠道：同一份提醒会发到所有开着的渠道。config 里是该渠道的地址、令牌等（只存在后台，公开页不下发） */
export interface Channel {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  config: Record<string, string>;
}

export interface PublicSectionConfig {
  id: string;
  hidden?: boolean;
  /** 12 栏网格上的位置和大小，四个一起存；高度是下限，内容更高时卡片自动长高 */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** 只有指标卡有：用哪个模板、显示哪些数据 */
  metric?: PublicMetricCard;
}

export type PublicMetricTemplate = 'number' | 'trend' | 'compare' | 'share' | 'rows';
export interface PublicMetricCard {
  template: PublicMetricTemplate;
  items: string[];
}

export interface PublicPageConfig {
  browserTitle?: string;
  bio?: string;
  /** 公开页单独的头像；缺省用 Settings.avatar */
  avatar?: string;
  /** false：访客页不显示主题按钮；缺省显示 */
  themeButton?: false;
  /** false：画布上自由摆放，可以留空；缺省自动吸附。只影响编辑，不下发给访客 */
  autoSnap?: false;
  sections?: PublicSectionConfig[];
}

export interface Settings {
  baseCurrency: string;
  /** 收支金额显示方向符号；缺省开启，不影响标价、余额及对比差额 */
  signedAmounts?: boolean;
  /** 盈亏配色：缺省绿盈红亏（收入、盈余、降价为绿）；red 为红盈绿亏 */
  gainColor?: 'green' | 'red';
  /** 通知渠道；为空时沿用 notifyEmail 作为唯一的邮件渠道 */
  channels?: Channel[];
  /** 合租向成员收款的默认币种；缺省同本位币 */
  collectCurrency?: string;
  /** 新建订阅默认的支付方式 */
  defaultMethodId?: string;
  notifyEmail: string;
  remindDays: number;
  notifyHour: number;
  timezone: string;
  publicView: boolean;
  /** 公开页不展示的订阅 id；缺省全部展示，新加的订阅默认也展示 */
  publicHidden?: string[];
  monthlyDigest: boolean;
  icsToken?: string;
  displayName: string;
  /** 侧边栏、公开页与合租里「我」的头像：图片链接或上传后的 data URL；缺省用 Calends 图标 */
  avatar?: string;
  /** 公开页标题（页头和浏览器页签）；缺省「名字的订阅」 */
  publicTitle?: string;
  /** 公开页自定义；缺省时页面保持默认样子。规则见 shared/public-layout.ts */
  publicPage?: PublicPageConfig;
  /** 侧边栏显示「即将扣款」，以及往后看多少天；缺省显示、45 天 */
  sidebarUpcoming?: boolean;
  /** 侧边栏「即将扣款」往后看几天；0 = 看到本月月底 */
  upcomingDays?: number;
  /** 侧边栏里隐藏的模块（路由名） */
  hiddenNav?: string[];
  /** 侧边栏模块的顺序（overview、list、calendar…），用户在设置里拖出来的；没列到的按默认位置 */
  navOrder?: string[];
  /** 打开后台时进入的页面（路由名，空为概览） */
  startPage?: string;
  /** 每周从哪天开始：1 周一（缺省）、0 周日 */
  weekStart?: 0 | 1;
  /** AI 接入（MCP）总开关；关闭后 /mcp 拒绝所有请求；缺省开启 */
  aiEnabled?: boolean;
  /** 最多同时登录的设备数；超出时最久未活动的设备被挤下线；缺省 10 */
  maxSessions?: number;
  /** 分类注册表（名称、图标、颜色），顺序即显示顺序；缺省按内置预设和已用分类推导，见 shared/categories.ts */
  categories?: Category[];
  /** 界面、提醒邮件、MCP 的语言；缺省跟随浏览器 */
  language?: string;
  /** 跟随浏览器时，后台最近一次实际使用的语言（提醒邮件、MCP 用它） */
  languageSeen?: string;
  /** 站点地址：没配置 SITE_URL 时，后台访问时记下，供定时提醒里的链接使用 */
  siteUrl?: string;
}

export interface FxTable {
  base: 'USD';
  rates: Record<string, number>;
  fetchedAt: string;
}

/** 历史汇率：date → { CCY: 1 USD 可换多少 } */
export type FxHistory = Record<string, Record<string, number>>;

export interface AppState {
  /** Authenticated state snapshot revision; absent on public/demo state. */
  rev?: number;
  subscriptions: Subscription[];
  methods: PaymentMethod[];
  /** 人：合租成员、代付对象的名册（公开页不下发） */
  people?: Person[];
  settings: Settings;
  fx: FxTable;
  /** 扣款日的历史汇率；缺失的日期用相邻日期或当前汇率兜底 */
  fxHistory?: FxHistory;
  /** 界面配置（视图、排序、主题等），多台设备同步；公开页不下发 */
  prefs?: Prefs;
  /** 匿名公开视图时为 true（已脱敏、只读） */
  readonly?: boolean;
  /** 文件中心的元数据（不含内容）；公开页不下发 */
  files?: FileMeta[];
  /** 文件存储可用（Cloudflare 绑定了 FILES，或 Docker 数据目录） */
  filesEnabled?: boolean;
}

export const BALANCE_KINDS: MethodKind[] = ['appstore', 'googleplay', 'giftcard', 'prepaid', 'phone', 'paypal', 'alipay', 'wechat', 'crypto'];

/**
 * 账户的三层：钱只会从低层流向高层，再到订阅。
 * - fund 资金账户：钱真正存放的地方，前面没有别的账户（银行卡、虚拟卡、加密货币、礼品卡、话费）；
 * - wallet 支付钱包：可以有自己的余额，也可以绑资金账户（微信支付、支付宝、PayPal、Apple Pay）；
 * - store 商城账户：可以有自己的余额，也可以绑支付钱包或资金账户（App Store、Google Play）。
 * 层级完全由类型决定，不另存字段，旧账本不用迁移。
 */
export type MethodLayer = 'fund' | 'wallet' | 'store';
export const METHOD_LAYERS: MethodLayer[] = ['fund', 'wallet', 'store'];
export const KIND_LAYER: Record<MethodKind, MethodLayer> = {
  debit: 'fund',
  credit: 'fund',
  prepaid: 'fund',
  crypto: 'fund',
  giftcard: 'fund',
  phone: 'fund',
  other: 'fund',
  wechat: 'wallet',
  alipay: 'wallet',
  paypal: 'wallet',
  applepay: 'wallet',
  appstore: 'store',
  googleplay: 'store',
};

/** 内置多资金池的超级钱包类型：编辑器提供一键创建子资金池快捷预设（零钱/零钱通/分付、余额/余额宝/花呗、多币种余额/信用等） */
export const WALLET_CONTAINER_KINDS: MethodKind[] = ['wechat', 'alipay', 'paypal'];

/** 头像地址：没设置时用产品图标 */
export const avatarOf = (s: Pick<Settings, 'avatar'>) => s.avatar || '/icons/logo.svg';

/** 提前几天提醒的可选值：设置页的默认与订阅自己的提醒共用；-1 表示关闭 */
export const REMIND_DAYS = [0, 1, 2, 3, 5, 7, 14, 30] as const;

export const DEFAULT_SETTINGS: Settings = {
  baseCurrency: 'USD',
  notifyEmail: '',
  remindDays: 3,
  notifyHour: 9,
  timezone: 'UTC',
  // 新部署默认不公开，需要时到设置里打开
  publicView: false,
  monthlyDigest: true,
  displayName: '',
};

/** 实际生效的通知渠道：没配过渠道时，把旧的「通知邮箱」当成一个邮件渠道 */
export function channelsOf(s: Settings): Channel[] {
  if (s.channels) return s.channels;
  return s.notifyEmail ? [{ id: 'email', kind: 'email', name: t('core.channel.email'), enabled: true, config: { to: s.notifyEmail } }] : [];
}

/** 买断的合租只收一次：收费周期按 100 年算，避免无限长的周期让日期计算失效 */
export const LIFETIME_BILL_MONTHS = 1200;

/** 自定义收费周期最长 10 年（按月计） */
export const MAX_BILL_MONTHS = 120;
export const validBillMonths = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_BILL_MONTHS;
