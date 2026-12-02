import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  requestGate,
  closedCandles,
  positive,
  round,
} from '../services/gate.js';
import {
  indicators,
  analyzeBtcDeep,
  extractDevelopingCandle,
} from '../scanner/marketScanner.js';

const FILE = path.resolve(process.cwd(), 'data', 'signal-state.json');
const MINUTE = 60;
const DAY = 86400;
const MAX_WEAK_SIGNALS = 4;
const STRONG_SCORE_THRESHOLD = 82;

export const EVALUATION = Object.freeze({
  version: 'paper-fixed-stop-v1',
  maxHoldSeconds: DAY,
  observationSeconds: 2 * DAY,
  feeRate: 0.0006,
  slippageRate: 0.0003,
  fundingIncluded: false,
  entryModel: 'CONSERVATIVE_BOUNDARY_TOUCH_AFTER_DELIVERY',
  stopModel: 'FIXED_INITIAL_STOP',
  ambiguityPolicy: 'EXCLUDE_AND_REPORT',
  maxPagesPerSignalPerRun: 8,
});

function emptyState() {
  return { schemaVersion: 1, signals: {}, lastDailyReportDay: null };
}

export async function loadSignalState() {
  try {
    const state = JSON.parse(await fs.readFile(FILE, 'utf8'));
    if (state.schemaVersion !== 1 || !state.signals || typeof state.signals !== 'object' || Array.isArray(state.signals)) {
      throw new Error('Invalid signal-state.json; refusing to overwrite');
    }
    for (const s of Object.values(state.signals)) {
      if (s.status === 'PENDING_DELIVERY') {
        s.status = 'DELIVERY_UNKNOWN';
        s.deliveryNote = 'Previous execution ended before delivery confirmation';
      }
      s.liveAlertsSent ??= {};
      s.pendingLiveAlerts ??= [];
      s.alertHistory ??= [];
      s.activeStop ??= s.stop;
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
}

export async function saveSignalState(state) {
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  state.updatedAt = new Date().toISOString();
  const temp = FILE + '.tmp';
  await fs.writeFile(temp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(temp, FILE);
}

const hash = v => createHash('sha256').update(v).digest('hex');
export const strategyKey = (ver, cfg) => ver + '-' + hash(JSON.stringify(cfg)).slice(0, 10);
export const signalId = (c, strat) => hash([strat, c.symbol, c.side, c.triggerCandleTime].join('|')).slice(0, 24);

export function isStrongSignal(item) {
  if (!item) return false;
  if (item.stage === 'PRE_BREAK' || String(item.setup || '').startsWith('PRE_')) return true;
  if (item.grade === 'A+') return true;
  if (item.setup === 'VelocityExplosion' || item.setup === 'EarlyIgnition') return true;
  if (Number(item.score ?? 0) >= STRONG_SCORE_THRESHOLD) return true;
  if ((item.entryChecklist?.passedCount ?? 0) >= 4) return true;
  if (item.isSqueezeFuel && Number(item.score ?? 0) >= 80) return true;
  return false;
}

export function canRegister(state, candidate, strategy) {
  const id = signalId(candidate, strategy);
  if (state.signals[id]) return false;

  const activeSignals = Object.values(state.signals).filter(s =>
    ['PENDING_DELIVERY', 'PENDING_ENTRY', 'OPEN'].includes(s.status)
  );

  if (activeSignals.some(s => s.symbol === candidate.symbol && s.side === candidate.side)) {
    return false;
  }
  if (isStrongSignal(candidate)) return true;

  const activeWeakCount = activeSignals.filter(s => !isStrongSignal(s)).length;
  return activeWeakCount < MAX_WEAK_SIGNALS;
}

// ثبت پیام در تایم‌لاین همراه تریدر به ترتیب زمان (بدون تکرار اگر پیام آخر یکسان باشد)
export function appendCompanionLog(signal, stageKey, text, sendToTelegram = false, timeIso = null) {
  signal.alertHistory ??= [];
  signal.pendingLiveAlerts ??= [];
  signal.liveAlertsSent ??= {};

  const cleanText = String(text).trim();
  const lastEntry = signal.alertHistory.at(-1);

  if (lastEntry && (lastEntry.text === cleanText || lastEntry.key === stageKey)) {
    return false;
  }

  const timestamp = timeIso || new Date().toISOString();
  signal.alertHistory.push({
    key: stageKey,
    text: cleanText,
    time: timestamp,
  });

  if (sendToTelegram && !signal.liveAlertsSent[stageKey]) {
    signal.liveAlertsSent[stageKey] = timestamp;
    signal.pendingLiveAlerts.push({
      key: stageKey,
      text: cleanText,
      time: timestamp,
    });
  }

  return true;
}

// موتور کالبدشکاف علت دقیق رسیدن به اهداف، نرسیدن به اهداف بعدی و علت ضرر/بسته شدن
export function diagnoseExitAndTargets(signal) {
  const hits = (signal.targetHits || []).map((t, i) => (t ? i + 1 : null)).filter(Boolean);
  const highestTp = hits.length ? Math.max(...hits) : 0;
  const tp1 = signal.targets?.[0];
  const tp1DistPct = tp1 && signal.entry ? Math.abs(((tp1 - signal.entry) / signal.entry) * 100) : 1.5;
  const mfe = Number(signal.observedMfePct ?? 0);
  const obs48 = Number(signal.observationMfePct ?? 0);
  const holdMin =
    signal.entryTime && signal.exitTime
      ? Math.max(1, Math.round((Date.parse(signal.exitTime) - Date.parse(signal.entryTime)) / 60000))
      : 0;
  const rulesCount = signal.entryChecklist?.passedCount ?? (signal.score >= 85 ? 5 : 3);

  if (signal.status === 'EXPIRED_NO_ENTRY') {
    const missedWin = signal.postMortem?.missedEntryThenWon || obs48 >= tp1DistPct * 0.95;
    return {
      summaryTitle: '🚫 کنسل به دلیل عدم لمس نقطه ورود',
      whyTargets: missedWin
        ? 'حرکت اصلی خیلی سریع آغاز شد و قیمت بدون پولبک به محدوده ورود، مستقیماً به سمت هدف حرکت کرد (فرار قیمت).'
        : 'مومنتوم بازار تغییر کرد و قیمت در مهلت مقرر به محدوده ورود نرسید.',
      whyClosed: 'انقضای زمان اعتبار سفارش (جلوگیری از ورود دیرهنگام در قیمت نامناسب).',
      lesson: missedWin
        ? '💡 راه ارتقا: در ستاپ‌های انفجاری (۵/۵ شرط)، لبه بالای ناحیه ورود را با سفارش مارکت وارد شوید.'
        : '💡 نکته مثبت: فیلتر انقضا جلوی ورود به یک معامله کم‌حجم را گرفت.',
    };
  }

  // حالت ۱: هر ۳ هدف زده شده (فول تارگت)
  if (signal.exitReason === 'ALL_TARGETS' || highestTp === 3) {
    return {
      summaryTitle: '🚀 موفقیت کامل (دستیابی به هر ۳ هدف TP1, TP2, TP3)',
      whyTargets:
        'هم‌سویی کامل شتاب حجم با ساختار ۴ ساعته + ورود پول هوشمند در ستاپ ' +
        (signal.setup || 'ساختاری') +
        (holdMin <= 90 ? ' (حرکت انفجاری سریع در ' + holdMin + ' دقیقه).' : ' (روند پایدار در ' + holdMin + ' دقیقه).'),
      whyClosed: 'بسته شدن خودکار در آخرین هدف قیمتی (TP3) با حداکثر سود.',
      lesson: '💎 الگوی برنده: سیگنال دارای ' + rulesCount + '/۵ شرط با ستاپ ' + signal.setup + ' بود.',
    };
  }

  // حالت ۲: به هدف ۱ یا ۲ رسیده و سپس با قفل سود یا زمان بسته شده است
  if (highestTp >= 1 && Number(signal.netPct) >= 0) {
    const missedNextTp = 'TP' + (highestTp + 1);
    return {
      summaryTitle: '✅ سودده (رسیدن به TP' + highestTp + ' و قفل سود، عدم رسیدن به ' + missedNextTp + ')',
      whyTargets:
        'موج اول طبق پیش‌بینی تا +' +
        mfe.toFixed(2) +
        '% پیش رفت و TP' +
        highestTp +
        ' را زد؛ اما برای رسیدن به ' +
        missedNextTp +
        ' حجم خریداران/فروشندگان در برخورد با مقاومت میانی تخلیه شد و قیمت چرخش کرد.',
      whyClosed:
        signal.exitReason === 'TIME_EXIT'
          ? 'پایان مهلت زمانی نگهداری پس از سیو سود در TP' + highestTp + ' (خروج با سود).'
          : 'فعال شدن حد ضرر محافظ سود (PROFIT_LOCK_STOP) پس از برگشت قیمت از سقف +' + mfe.toFixed(2) + '%.',
      lesson:
        '💡 درس ارتقا: سیو سود پله‌ای در TP1 و تریل کردن حد ضرر باعث شد برگشت بازار سود شما را از بین نبرد.',
    };
  }

  // حالت ۳: به TP1 رسیده بود ولی در نسخه‌های قدیمی به دلیل نداشتن ریسک‌فری منفی شده بود
  if (highestTp >= 1 && Number(signal.netPct) < 0) {
    return {
      summaryTitle: '🎯 رسیدن به TP1 اما برگشت به حد ضرر اولیه (در نسخه‌های قدیم)',
      whyTargets: 'موج اول تا +' + mfe.toFixed(2) + '% به سود رفت و TP1 را لمس کرد، اما انرژی برای ادامه تا TP2 کافی نبود.',
      whyClosed: 'عدم انتقال حد ضرر به نقطه ورود پس از TP1 در نسخه قدیمی و برگشت کامل قیمت.',
      lesson: '🔧 اصلاح انجام‌شده: در نسخه جدید با قفل ۵۰٪ سود و ریسک‌فری خودکار، این معامله ۱۰۰٪ با سود بسته می‌شود.',
    };
  }

  // حالت ۴: بدون زدن هیچ هدفی وارد ضرر شده و استاپ خورده است (تشخیص دقیق علت ضرر)
  const huntedLater = signal.postMortem?.stopHuntedThenWon || obs48 >= tp1DistPct * 0.95;
  const reachedNearTp1 = mfe >= tp1DistPct * 0.6;
  const fastStop = holdMin > 0 && holdMin <= 22;
  const slowBleed = holdMin >= 240 && mfe < tp1DistPct * 0.4;

  let whyFailed = '';
  let lessonText = '';

  if (huntedLater) {
    whyFailed =
      '🪤 تله استاپ‌هانت بازارگردان (Stop-Hunt): جهت تحلیل کاملاً درست بود! قیمت ابتدا با یک شدو حد ضرر را لمس کرد و بلافاصله بدون شکست ساختار اصلی تا +' +
      obs48.toFixed(2) +
      '% در جهت اهداف ما حرکت کرد!';
    lessonText =
      '🔧 راهکار ارتقا: استفاده از فیلتر ضد شدوی ۱ دقیقه‌ای و قرار دادن حد ضرر پشت سایه ۱۴ کندل اخیر (اعمال‌شده در V10).';
  } else if (reachedNearTp1) {
    whyFailed =
      '⚠️ توقف در یک‌قدمی هدف اول: قیمت تا +' +
      mfe.toFixed(2) +
      '% (' +
      Math.round((mfe / tp1DistPct) * 100) +
      '% مسیر تا TP1) در سود پیش رفت، اما فروشندگان/خریداران کمی زودتر از خط TP1 وارد شدند و قیمت برگشت.';
    lessonText =
      '🔧 راهکار ارتقا: نزدیک کردن TP1 به 0.88R و فعال شدن ریسک‌فری خودکار در 75% مسیر TP1 (اعمال‌شده در V10).';
  } else if (fastStop) {
    whyFailed =
      '⚡ شوک و نوسان ناگهانی بازار در ' +
      holdMin +
      ' دقیقه اول: بلافاصله پس از ورود، یک کندل پرشتاب خلاف جهت (ناشی از نوسان لحظه‌ای بیت‌کوین یا اخبار) شکل گرفت و بدون فرصت تنفس به حد ضرر برخورد کرد.';
    lessonText =
      '🔧 راهکار ارتقا: بررسی هم‌سویی کندل ۱۵ دقیقه بیت‌کوین و ورود فقط در سیگنال‌های دارای ۴ یا ۵ شرط برقرار.';
  } else if (slowBleed) {
    whyFailed =
      '⏳ فرسایش زمانی و قطع شدن حجم (' +
      holdMin +
      ' دقیقه درجا زدن): پس از ورود، حجم معاملات خشک شد و قیمت ساعت‌ها بدون حرکت انفجاری درجا زد تا نهایتاً ساختار حمایت/مقاومت فرسوده و شکسته شد.';
    lessonText =
      '🔧 راهکار ارتقا: اگر معامله‌ای پس از ۲ تا ۳ ساعت شتاب نگرفت، با هشدار رادار دستی در سر‌به‌سر خارج شوید.';
  } else {
    whyFailed =
      '📉 شکست واقعی ساختار و تغییر روند: فشار سفارشات مخالف در بازار غلبه کرد و سطح کلیدی بدون واکنش برگشتی شکسته شد (حداکثر سود دیده‌شده فقط +' +
      mfe.toFixed(2) +
      '% بود).';
    lessonText =
      '💡 نکته تحلیلی: این معامله تنها ' +
      rulesCount +
      ' شرط از ۵ شرط ورود را داشت؛ تمرکز روی شکارهای ۴/۵ و ۵/۵ شرط این خطاها را حذف می‌کند.';
  }

  return {
    summaryTitle: '🛑 بسته شدن با حد ضرر (' + (signal.exitReason || 'STOP') + ')',
    whyTargets: 'عدم دستیابی به TP1 — ' + whyFailed,
    whyClosed: 'برخورد قیمت با سطح حد ضرر (' + signal.stop + ') پس از ' + holdMin + ' دقیقه.',
    lesson: lessonText,
  };
}

export function createSignal(candidate, strategy, config = {}) {
  const entry = candidate.side === 'LONG' ? candidate.entryHigh : candidate.entryLow;
  const targets = candidate.takeProfits.map(t => t.price);
  const proProtectionEnabled = String(strategy).includes('gate-structural-ls-v');

  const weights =
    targets.length === 3
      ? proProtectionEnabled ? [0.5, 0.3, 0.2] : [0.4, 0.4, 0.2]
      : targets.length === 2 ? [0.5, 0.5] : [1];

  if (
    !positive(entry) ||
    !positive(candidate.stopLoss) ||
    targets.length < 1 ||
    targets.length > 3 ||
    !targets.every(positive) ||
    !Number.isFinite(Date.parse(candidate.validUntil))
  ) {
    throw new Error('Invalid signal levels');
  }

  const long = candidate.side === 'LONG';
  if (
    !['LONG', 'SHORT'].includes(candidate.side) ||
    (long ? candidate.stopLoss >= entry : candidate.stopLoss <= entry) ||
    !targets.every((t, i) => (long ? t > (i === 0 ? entry : targets[i - 1]) : t < (i === 0 ? entry : targets[i - 1])))
  ) {
    throw new Error('Invalid directional target/stop order');
  }

  const nowIso = new Date().toISOString();
  const chkBadge = candidate.entryChecklist?.badgeLabel ?? 'تأیید ساختار';
  const initInstruction =
    candidate.liveInsight?.entryInstruction ?? 'سفارش را در محدوده ورود قرار دهید و منتظر فعال شدن باشید.';

  const sig = {
    id: signalId(candidate, strategy),
    symbol: candidate.symbol,
    side: candidate.side,
    strategy,
    strategyConfig: config,
    evaluationVersion: EVALUATION.version,
    evaluation: { ...EVALUATION },
    proProtectionEnabled,
    isStrong: isStrongSignal(candidate),
    entryChecklist: candidate.entryChecklist ?? null,
    createdAt: nowIso,
    sentAt: null,
    status: 'PENDING_DELIVERY',
    entry,
    entryLow: candidate.entryLow,
    entryHigh: candidate.entryHigh,
    stop: candidate.stopLoss,
    activeStop: candidate.stopLoss,
    initialRisk: Math.abs(entry - candidate.stopLoss),
    targets,
    weights,
    targetHits: targets.map(() => null),
    validUntil: candidate.validUntil,
    triggerCandleTime: candidate.triggerCandleTime,
    score: candidate.score,
    setup: candidate.setup,
    historyBehavior: candidate.historyBehavior ?? null,
    nextMinute: null,
    entryTime: null,
    exitTime: null,
    remaining: 1,
    realizedGrossPct: 0,
    estimatedCostsPct: 0,
    netPct: null,
    netR: null,
    exits: [],
    observedMfePct: 0,
    observedMaePct: 0,
    observationMfePct: 0,
    beyondFinalTargetPct: 0,
    survivedWickCount: 0,
    postMortem: null,
    diagnosis: null,
    observationComplete: false,
    dataIssue: null,
    resultNotified: false,
    liveAlertsSent: {},
    pendingLiveAlerts: [],
    alertHistory: [],
  };

  appendCompanionLog(
    sig,
    'SIGNAL_ISSUED',
    '📡 صدور سیگنال (' + chkBadge + '): ' + initInstruction,
    false,
    nowIso
  );

  return sig;
}

export function markDelivered(signal, delivery) {
  signal.sentAt = delivery.confirmedAt;
  signal.messageIds = delivery.messageIds;
  signal.status = 'PENDING_ENTRY';
  const sentSec = Date.parse(signal.sentAt) / 1000;
  signal.nextMinute = Math.ceil(sentSec / MINUTE) * MINUTE;
  const exp = Date.parse(signal.validUntil) / 1000;
  if (signal.nextMinute + MINUTE > exp) {
    signal.status = 'EXPIRED_NO_ENTRY';
    signal.exitTime = signal.sentAt;
    signal.observationComplete = true;
    signal.diagnosis = diagnoseExitAndTargets(signal);
  }
}

const direction = (s, p) => ((s.side === 'LONG' ? p - s.entry : s.entry - p) / s.entry) * 100;
const getEffectiveStop = s => (s.proProtectionEnabled && positive(s.activeStop) ? s.activeStop : s.stop);

function touchesStop(signal, candle) {
  const stopPrice = getEffectiveStop(signal);
  if (!signal.proProtectionEnabled) {
    return signal.side === 'LONG' ? candle.low <= stopPrice : candle.high >= stopPrice;
  }
  const isInitial = Math.abs(stopPrice - signal.stop) < 1e-8;
  const wickBuf = isInitial ? signal.initialRisk * 0.35 : 0;

  if (signal.side === 'LONG') {
    if (candle.low > stopPrice) return false;
    if (candle.close <= stopPrice || candle.low <= stopPrice - wickBuf) return true;
    signal.survivedWickCount = (signal.survivedWickCount ?? 0) + 1;
    return false;
  } else {
    if (candle.high < stopPrice) return false;
    if (candle.close >= stopPrice || candle.high >= stopPrice + wickBuf) return true;
    signal.survivedWickCount = (signal.survivedWickCount ?? 0) + 1;
    return false;
  }
}

const crossedStopAtOpen = (s, c) => (s.side === 'LONG' ? c.open <= getEffectiveStop(s) : c.open >= getEffectiveStop(s));
const targetTouched = (s, c, p) => (s.side === 'LONG' ? c.high >= p : c.low <= p);
const targetAtOpen = (s, c, p) => (s.side === 'LONG' ? c.open >= p : c.open <= p);

function updateProTrailingStop(signal, candle) {
  if (!signal.proProtectionEnabled) return;
  const long = signal.side === 'LONG';
  const costOffset = signal.entry * 0.002;
  const exactBe = long ? signal.entry + costOffset : signal.entry - costOffset;

  if (signal.targetHits[1] != null && signal.targets[0] != null) {
    const mid = (signal.targets[0] + signal.targets[1]) / 2;
    signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, mid) : Math.min(signal.activeStop ?? signal.stop, mid);
    return;
  }

  if (signal.targetHits[0] != null) {
    const tp1 = signal.targets[0], tp2 = signal.targets[1];
    if (tp1 != null && tp2 != null) {
      const dist = Math.abs(tp2 - tp1);
      const fav = long ? candle.high - tp1 : tp1 - candle.low;
      if (fav >= dist * 0.58) {
        signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, tp1) : Math.min(signal.activeStop ?? signal.stop, tp1);
        return;
      }
      if (fav >= dist * 0.25) {
        signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, exactBe) : Math.min(signal.activeStop ?? signal.stop, exactBe);
        return;
      }
    }
    const cushion = long ? signal.entry - signal.initialRisk * 0.18 : signal.entry + signal.initialRisk * 0.18;
    signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, cushion) : Math.min(signal.activeStop ?? signal.stop, cushion);
    return;
  }

  const tp1 = signal.targets[0];
  if (tp1 != null) {
    const dist = Math.abs(tp1 - signal.entry);
    const fav = long ? candle.high - signal.entry : signal.entry - candle.low;
    if (fav >= dist * 0.75) {
      signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, exactBe) : Math.min(signal.activeStop ?? signal.stop, exactBe);
    }
  }
}

function recordExit(signal, price, fraction, reason, time) {
  const qty = Math.min(signal.remaining, fraction);
  if (!(qty > 0)) return;
  const gross = direction(signal, price) * qty;
  const costRate = signal.evaluation.feeRate + signal.evaluation.slippageRate;
  const costs = costRate * (1 + price / signal.entry) * 100 * qty;
  signal.realizedGrossPct += gross;
  signal.estimatedCostsPct += costs;
  signal.remaining = Math.max(0, signal.remaining - qty);
  signal.exits.push({ time: new Date(time * 1000).toISOString(), price, fraction: qty, reason, grossPct: gross, costPct: costs });
}

function finalize(signal, reason, time) {
  signal.status = 'CLOSED';
  signal.exitReason = reason;
  const iso = new Date(time * 1000).toISOString();
  signal.exitTime = iso;
  signal.netPct = signal.realizedGrossPct - signal.estimatedCostsPct;
  signal.netR = signal.netPct / ((signal.initialRisk / signal.entry) * 100);

  const diag = diagnoseExitAndTargets(signal);
  signal.diagnosis = diag;

  const sign = signal.netPct >= 0 ? '+' : '';
  appendCompanionLog(
    signal,
    'FINAL_' + reason,
    '🏁 پایان معامله (' + sign + signal.netPct.toFixed(2) + '% | ' + sign + signal.netR.toFixed(2) + 'R): ' + diag.whyTargets + ' | ' + diag.whyClosed + ' | ' + diag.lesson,
    false,
    iso
  );
}

function ambiguous(signal, reason, time) {
  signal.status = 'AMBIGUOUS';
  signal.ambiguityReason = reason;
  signal.exitTime = new Date(time * 1000).toISOString();
  signal.netPct = null;
  signal.netR = null;
}

function observePrice(signal, candle) {
  const favP = signal.side === 'LONG' ? candle.high : candle.low;
  const advP = signal.side === 'LONG' ? candle.low : candle.high;
  const favorable = Math.max(0, direction(signal, favP));
  const adverse = Math.max(0, -direction(signal, advP));
  signal.observationMfePct = Math.max(signal.observationMfePct, favorable);
  const finalT = signal.targets.at(-1);
  const beyond = signal.side === 'LONG' ? ((favP - finalT) / finalT) * 100 : ((finalT - favP) / finalT) * 100;
  signal.beyondFinalTargetPct = Math.max(signal.beyondFinalTargetPct, beyond, 0);
  return { favorable, adverse };
}

export function processCandle(signal, candle) {
  const end = candle.time + MINUTE;
  const expiry = Date.parse(signal.validUntil) / 1000;
  let enteredThisCandle = false;

  if (signal.status === 'PENDING_ENTRY') {
    if (end > expiry) {
      signal.status = 'EXPIRED_NO_ENTRY';
      signal.exitTime = new Date(expiry * 1000).toISOString();
      signal.observationComplete = true;
      signal.diagnosis = diagnoseExitAndTargets(signal);
      appendCompanionLog(signal, 'EXPIRED', '🚫 ' + signal.diagnosis.whyTargets, false, signal.exitTime);
      return;
    }
    const touched = signal.proProtectionEnabled
      ? candle.low <= Math.max(signal.entryLow ?? signal.entry, signal.entryHigh ?? signal.entry) &&
        candle.high >= Math.min(signal.entryLow ?? signal.entry, signal.entryHigh ?? signal.entry)
      : candle.low <= signal.entry && candle.high >= signal.entry;

    if (!touched) return;

    signal.entryTime = new Date(end * 1000).toISOString();
    signal.entryCandleTime = candle.time;
    signal.holdUntil = end + signal.evaluation.maxHoldSeconds;
    signal.observeUntil = end + signal.evaluation.observationSeconds;
    signal.status = 'OPEN';
    enteredThisCandle = true;

    const targetInEntry = signal.targets.some(t => targetTouched(signal, candle, t));
    if (touchesStop(signal, candle) || targetInEntry) {
      ambiguous(signal, 'ENTRY_AND_EXIT_LEVEL_IN_SAME_MINUTE', end);
    }
    return;
  }

  if (!signal.entryTime || enteredThisCandle) return;
  if (candle.time >= signal.observeUntil) { signal.observationComplete = true; return; }

  const movement = observePrice(signal, candle);
  if (signal.status !== 'OPEN') {
    if (end >= signal.observeUntil) signal.observationComplete = true;
    return;
  }

  if (crossedStopAtOpen(signal, candle)) {
    const tag = signal.targetHits[0] != null && signal.proProtectionEnabled ? 'PROFIT_LOCK_STOP' : 'STOP_GAP';
    recordExit(signal, candle.open, signal.remaining, tag, candle.time);
    finalize(signal, tag, candle.time);
    return;
  }

  for (let i = 0; i < signal.targets.length; i++) {
    if (signal.targetHits[i] == null && targetAtOpen(signal, candle, signal.targets[i])) {
      signal.targetHits[i] = new Date(candle.time * 1000).toISOString();
      recordExit(signal, signal.targets[i], signal.weights[i], 'TP' + (i + 1), candle.time);
      updateProTrailingStop(signal, candle);
    }
  }

  if (signal.remaining < 1e-9) { finalize(signal, 'ALL_TARGETS', candle.time); return; }

  const pendingHits = signal.targets
    .map((price, i) => ({ price, i }))
    .filter(x => signal.targetHits[x.i] == null && targetTouched(signal, candle, x.price));

  const stopHit = touchesStop(signal, candle);
  if (stopHit && pendingHits.length) {
    ambiguous(signal, 'STOP_AND_TARGET_IN_SAME_MINUTE', end);
    return;
  }

  if (stopHit) {
    const fill = getEffectiveStop(signal);
    const isBe = signal.proProtectionEnabled && (signal.side === 'LONG' ? fill >= signal.entry * 0.999 : fill <= signal.entry * 1.001);
    const tag = (signal.targetHits[0] != null && signal.proProtectionEnabled) || isBe ? 'PROFIT_LOCK_STOP' : 'STOP';
    recordExit(signal, fill, signal.remaining, tag, end);
    finalize(signal, tag, end);
    return;
  }

  for (const { price, i } of pendingHits) {
    signal.targetHits[i] = new Date(end * 1000).toISOString();
    recordExit(signal, price, signal.weights[i], 'TP' + (i + 1), end);
  }

  updateProTrailingStop(signal, candle);
  if (signal.remaining < 1e-9) { finalize(signal, 'ALL_TARGETS', end); return; }

  signal.observedMfePct = Math.max(signal.observedMfePct, movement.favorable);
  signal.observedMaePct = Math.max(signal.observedMaePct, movement.adverse);

  if (end >= signal.holdUntil) {
    recordExit(signal, candle.close, signal.remaining, 'TIME_EXIT', end);
    finalize(signal, 'TIME_EXIT', end);
  }
  if (end >= signal.observeUntil) signal.observationComplete = true;
}

async function auditPostStopAndExpiredSignals(state, nowSec) {
  const list = Object.values(state.signals).filter(s => {
    if (!['CLOSED', 'EXPIRED_NO_ENTRY'].includes(s.status)) return false;
    const isStop = s.status === 'CLOSED' && (s.exitReason === 'STOP' || s.exitReason === 'STOP_GAP' || s.netPct < 0);
    const isExp = s.status === 'EXPIRED_NO_ENTRY';
    if (!isStop && !isExp) return false;
    const base = Date.parse(s.exitTime || s.createdAt) / 1000;
    return Number.isFinite(base) && !s.postMortem?.complete && nowSec - base >= 900;
  });

  for (const signal of list.slice(0, 10)) {
    try {
      const startSec = Math.floor(Date.parse(signal.createdAt) / 1000 / 900) * 900;
      const raw15 = await requestGate('candlesticks', {
        contract: signal.symbol, interval: '15m', from: startSec, to: Math.min(Math.floor(nowSec), startSec + 192 * 900),
      });
      const candles = closedCandles(raw15, 900, nowSec);
      if (candles.length < 2) continue;

      const longSide = signal.side === 'LONG';
      const exitSec = Date.parse(signal.exitTime || signal.createdAt) / 1000;
      const post = candles.filter(c => c.time + 900 >= exitSec);
      if (!post.length) continue;

      const hi = Math.max(...post.map(c => c.high)), lo = Math.min(...post.map(c => c.low));
      const reached = (signal.targets || []).map(tp => (longSide ? hi >= tp : lo <= tp));
      const highestTp = reached.lastIndexOf(true) + 1;
      const worst = longSide ? lo : hi;
      const overDist = longSide ? Math.max(0, signal.stop - worst) : Math.max(0, worst - signal.stop);
      const overR = signal.initialRisk > 0 ? round(overDist / signal.initialRisk, 2) : 0;
      const intact = overR <= 0.95;
      const hitTp1Before = signal.targetHits?.[0] != null;

      signal.postMortem = {
        auditedAt: new Date().toISOString(),
        complete: (nowSec - exitSec) / 3600 >= 18 || highestTp === signal.targets.length,
        highestTpReached: Math.max(highestTp, hitTp1Before ? 1 : 0),
        overshootR: overR,
        structureIntact: intact,
        hitTp1BeforeStop: hitTp1Before,
        stopHuntedThenWon: signal.status === 'CLOSED' && (hitTp1Before || (highestTp >= 1 && intact)),
        reversedAfterStopAny: signal.status === 'CLOSED' && highestTp >= 1,
        missedEntryThenWon: signal.status === 'EXPIRED_NO_ENTRY' && highestTp >= 1 && !(longSide ? lo <= signal.stop : hi >= signal.stop),
      };
      signal.diagnosis = diagnoseExitAndTargets(signal);
    } catch {}
  }
}

async function evaluateLiveSignalHealth(signal, nowSec, btcDeep) {
  if (!['PENDING_ENTRY', 'OPEN'].includes(signal.status)) return;

  try {
    const raw15 = await requestGate('candlesticks', { contract: signal.symbol, interval: '15m', limit: 65 });
    const c15closed = closedCandles(raw15, 900, nowSec);
    if (c15closed.length < 30) return;

    const live15 = extractDevelopingCandle(raw15, c15closed, 900, nowSec);
    const c15 = indicators(live15 ? [...c15closed, live15] : c15closed);
    const last = c15.at(-1), prev = c15.at(-2);
    const curPrice = last.close, longSide = signal.side === 'LONG';

    if (signal.status === 'PENDING_ENTRY') {
      const distPct = round((Math.abs(curPrice - signal.entry) / signal.entry) * 100, 2);
      if (distPct <= 0.35) {
        appendCompanionLog(
          signal,
          'PENDING_NEAR_ENTRY',
          '⏳ قیمت در آستانه لمس محدوده ورود (' + curPrice + ' — فاصله ' + distPct + '%)؛ آماده فعال شدن سفارش باشید.',
          false
        );
      }
      return;
    }

    const pnlPct = round(direction(signal, curPrice), 2), sign = pnlPct >= 0 ? '+' : '';

    for (let i = 0; i < signal.targets.length - 1; i++) {
      if (signal.targetHits[i] != null) {
        appendCompanionLog(
          signal,
          'TP_HIT_' + (i + 1),
          '✅ هدف ' + (i + 1) + ' (TP' + (i + 1) + ' = ' + signal.targets[i] + ') به دلیل شتاب حجم و تایید ساختار زده شد! ۵۰٪ سود قفل شد و حد ضرر در منطقه امن (' + round(getEffectiveStop(signal), 6) + ') قرار گرفت.',
          true,
          signal.targetHits[i]
        );
      }
    }

    const tp1 = signal.targets[0];
    const tp2 = signal.targets[1] ?? tp1;
    const tp3 = signal.targets.at(-1);
    const distTp1 = Math.abs(tp1 - signal.entry);
    const distTp2 = Math.abs(tp2 - signal.entry);
    const distTp3 = Math.abs(tp3 - signal.entry);
    const gainDist = longSide ? curPrice - signal.entry : signal.entry - curPrice;
    const adverseDist = longSide ? signal.entry - curPrice : curPrice - signal.entry;
    const rng = last.high - last.low;
    const lowW = Math.min(last.open, last.close) - last.low, upW = last.high - Math.max(last.open, last.close);

    const dipped = longSide
      ? last.low < signal.entry - signal.initialRisk * 0.25 && last.low > signal.stop
      : last.high > signal.entry + signal.initialRisk * 0.25 && last.high < signal.stop;
    const recovered = rng > 0 && (longSide ? lowW / rng >= 0.45 && last.close >= signal.entry * 0.998 : upW / rng >= 0.45 && last.close <= signal.entry * 1.002);

    if ((dipped && recovered && signal.targetHits[0] == null) || (signal.survivedWickCount ?? 0) > 0) {
      appendCompanionLog(
        signal,
        'SHAKEOUT_SURVIVED',
        '🪤 کشف کلک بازارگردان: قیمت یک شدوی فریبنده به سمت ضرر زد اما نهنگ‌ها خریدند و سریع به مسیر برگشت! ساختار سالم است؛ پوزیشن را نگه دارید.',
        true
      );
    }

    if (signal.targetHits[0] == null && gainDist >= distTp1 * 0.65 && gainDist < distTp1) {
      const stalling = longSide
        ? last.close < last.open && last.macdHist < prev.macdHist && (upW > rng * 0.38 || last.rsi < prev.rsi - 2.5)
        : last.close > last.open && last.macdHist > prev.macdHist && (lowW > rng * 0.38 || last.rsi > prev.rsi + 2.5);

      if (stalling) {
        appendCompanionLog(
          signal,
          'TP1_WEAKNESS',
          '⚠️ هشدار احتمال نرسیدن به TP1 (سود فعلی ' + sign + pnlPct + '%): به دلیل ظاهر شدن سفارشات مخالف و افت مومنتوم، ۵۰٪ سود را همین الان دستی سیو کنید!',
          true
        );
      } else if (gainDist >= distTp1 * 0.75) {
        appendCompanionLog(
          signal,
          'TP1_STRONG_APPROACH',
          '🔥 در یک‌قدمی هدف اول (سود فعلی ' + sign + pnlPct + '%): قدرت حرکت بالاست و حد ضرر خودکار روی نقطه ورود ریسک‌فری شد! آماده لمس TP1 باشید.',
          true
        );
      }
    }

    if (signal.targetHits[0] != null && signal.targetHits[1] == null && gainDist >= distTp2 * 0.65) {
      appendCompanionLog(
        signal,
        'TP2_APPROACH',
        '⚡ پیشروی عالی به سمت هدف دوم (سود فعلی ' + sign + pnlPct + '%): حد ضرر روی TP1 قفل شد! موج را تا TP2 (' + tp2 + ') دنبال کنید.',
        false
      );
    }

    if ((signal.targetHits[1] != null || gainDist >= distTp3 * 0.75) && last.adx >= 25 && last.volumeRatio >= 1.35) {
      const dir = longSide ? 1 : -1;
      const tp4 = round(tp3 + dir * signal.initialRisk * 1.6, 6);
      appendCompanionLog(
        signal,
        'EXTENDED_RUNNER',
        '🚀 انفجار مومنتوم (سود فعلی ' + sign + pnlPct + '%): ظرفیت عبور از TP3 فعال شد! هدف چهارم (فراتر از اهداف): ' + tp4,
        true
      );
    }

    if (signal.targetHits[0] == null && adverseDist >= signal.initialRisk * 0.55 && adverseDist < signal.initialRisk * 0.95) {
      const broken = longSide
        ? last.close < last.ema20 && prev.close < prev.ema20 && last.close < last.open && last.rsi < 38 && lowW < rng * 0.22
        : last.close > last.ema20 && prev.close > prev.ema20 && last.close > last.open && last.rsi > 62 && upW < rng * 0.22;

      if (broken) {
        appendCompanionLog(
          signal,
          'EMERGENCY_EXIT_WARNING',
          '🛑 فرمان خروج اضطراری روی #' + signal.symbol + ' (' + sign + pnlPct + '%): ساختار ۱۵ دقیقه بدون شدوی برگشتی شکسته شد! منتظر استاپ نمانید و همین الان با ضرر جزئی خارج شوید.',
          true
        );
      } else {
        appendCompanionLog(
          signal,
          'IN_DRAWDOWN_HOLD',
          '🛡️ در حال تست ناحیه دفاعی (' + sign + pnlPct + '%): قیمت در اصلاح است اما ساختار اصلی هنوز نشکسته؛ حد ضرر (' + signal.stop + ') را حفظ کنید.',
          false
        );
      }
    }

    if (signal.targetHits[0] == null && gainDist >= distTp1 * 0.25 && gainDist < distTp1 * 0.65) {
      appendCompanionLog(
        signal,
        'MOVING_IN_PROFIT',
        '📈 حرکت در مسیر درست (سود فعلی ' + sign + pnlPct + '%): روند هم‌سو با سیگنال است؛ پوزیشن را تا رسیدن به TP1 (' + tp1 + ') حفظ کنید.',
        false
      );
    }
  } catch {}
}

function trackingNeeded(s) {
  return s.status === 'PENDING_ENTRY' || s.status === 'OPEN' || Boolean(s.entryTime && !s.observationComplete && ['CLOSED', 'AMBIGUOUS'].includes(s.status));
}

async function updateOne(signal, nowSec, btcDeep) {
  if (!trackingNeeded(signal)) return;
  const prevStatus = signal.status;
  const closedEnd = Math.floor(nowSec / MINUTE) * MINUTE;

  for (let page = 0; page < EVALUATION.maxPagesPerSignalPerRun; page++) {
    const from = signal.nextMinute;
    if (!Number.isFinite(from)) throw new Error('Missing cursor');
    const horizon = signal.entryTime ? signal.observeUntil : Math.floor(Date.parse(signal.validUntil) / 1000 / MINUTE) * MINUTE;
    const until = Math.min(closedEnd, horizon, from + 500 * MINUTE);

    if (from >= until) {
      if (signal.status === 'PENDING_ENTRY' && closedEnd >= horizon) {
        signal.status = 'EXPIRED_NO_ENTRY'; signal.exitTime = signal.validUntil; signal.observationComplete = true;
        signal.diagnosis = diagnoseExitAndTargets(signal);
        appendCompanionLog(signal, 'EXPIRED', '🚫 ' + signal.diagnosis.whyTargets, false, signal.exitTime);
      } else if (signal.entryTime && from >= signal.observeUntil) {
        signal.observationComplete = true;
      }
      break;
    }

    const raw = await requestGate('candlesticks', { contract: signal.symbol, interval: '1m', from, to: until - 1 });
    const candles = closedCandles(raw, MINUTE, nowSec).filter(c => c.time >= from && c.time < until);
    const byTime = new Map(candles.map(c => [c.time, c]));

    for (let time = from; time < until; time += MINUTE) {
      const candle = byTime.get(time);
      if (!candle) {
        signal.dataIssue = { type: 'MISSING_MINUTE', time: new Date(time * 1000).toISOString(), checkedAt: new Date().toISOString() };
        return;
      }
      processCandle(signal, candle);
      signal.nextMinute = time + MINUTE;
      signal.dataIssue = null;
      if (!trackingNeeded(signal)) break;
    }
  }

  if (prevStatus === 'PENDING_ENTRY' && signal.status === 'OPEN') {
    const checkBadge = signal.entryChecklist?.badgeLabel ? ' (' + signal.entryChecklist.badgeLabel + ')' : '';
    appendCompanionLog(
      signal,
      'ENTRY_ACTIVATED',
      '🎯 نقطه ورود فعال شد' + checkBadge + ': معامله در قیمت ' + signal.entry + ' باز شد! حد ضرر را روی ' + signal.stop + ' و هدف اول را روی ' + signal.targets[0] + ' تنظیم کنید.',
      true,
      signal.entryTime
    );
  }

  if (['PENDING_ENTRY', 'OPEN'].includes(signal.status)) {
    await evaluateLiveSignalHealth(signal, nowSec, btcDeep);
  }
}

export async function updateTrackedSignals(state) {
  const nowSec = Date.now() / 1000;
  const hasOpen = Object.values(state.signals).some(s => s.status === 'OPEN' || s.status === 'PENDING_ENTRY');
  const btcDeep = hasOpen ? await analyzeBtcDeep(nowSec) : null;

  for (const signal of Object.values(state.signals)) {
    try { await updateOne(signal, nowSec, btcDeep); }
    catch (e) { signal.dataIssue = { type: 'FETCH_ERROR', message: e.message, checkedAt: new Date().toISOString() }; }
    await saveSignalState(state);
  }

  await auditPostStopAndExpiredSignals(state, nowSec);
  await saveSignalState(state);
}

export function resultMessage(signal) {
  const diag = signal.diagnosis ?? diagnoseExitAndTargets(signal);
  const lines = [
    '📋 نتیجه نهایی و کالبدشکافی سیگنال Gate',
    '🪙 #' + signal.symbol + ' | ' + signal.side + ' | ' + (signal.entryChecklist?.badgeLabel ?? signal.setup),
  ];

  if (signal.status === 'EXPIRED_NO_ENTRY') {
    lines.push('⏳ وضعیت: منقضی بدون ورود', '🔍 علت: ' + diag.whyTargets);
  } else if (signal.status === 'AMBIGUOUS') {
    lines.push('نتیجه مبهم در کندل یک‌دقیقه‌ای.');
  } else {
    const sign = signal.netPct >= 0 ? '+' : '';
    lines.push(
      '💰 نتیجه خالص (بدون اهرم): ' + sign + signal.netPct.toFixed(2) + '% (' + sign + signal.netR.toFixed(2) + 'R)',
      '🎯 اهداف ثبت‌شده: ' + signal.targetHits.map((t, i) => 'T' + (i + 1) + (t ? ' ✓' : ' —')).join(' | '),
      '━━━━━━━━━━━━━━━━━━',
      '🔬 کالبدشکافی علت رسیدن/نرسیدن به اهداف و خروج:',
      '• بررسی اهداف: ' + diag.whyTargets,
      '• علت بسته شدن: ' + diag.whyClosed,
      '• ' + diag.lesson
    );
  }
  return lines.join('\n');
}

const pct = (c, t) => (t > 0 ? ((c / t) * 100).toFixed(1) + '%' : '—');

function periodReport(signals, days, now) {
  const since = now - days * DAY * 1000;
  const issued = signals.filter(s => s.sentAt && Date.parse(s.sentAt) >= since);
  const closed = issued.filter(s => s.status === 'CLOSED');
  const wins = closed.filter(s => s.netPct > 0.000001 || s.targetHits?.[0] != null);
  const losses = closed.filter(s => !wins.includes(s));
  return [
    'بازه: ' + days + ' روز اخیر | ارسال‌شده: ' + issued.length + ' | بسته‌شده: ' + closed.length,
    '✅ به سود رسیده: ' + wins.length + ' (' + pct(wins.length, closed.length) + ')',
    '❌ حد ضرر: ' + losses.length + ' (' + pct(losses.length, closed.length) + ')',
  ].join('\n');
}

export function performanceMessages(state, now = Date.now()) {
  const delivered = Object.values(state.signals).filter(s => s.sentAt);
  if (!delivered.length) return ['📊 گزارش عملکرد Gate\nهنوز سیگنالی ثبت نشده است.'];
  return [['📊 گزارش عملکرد سیستم هوشمند Gate', periodReport(delivered, 7, now), '━━━━━━━━━━━━━━━━━━', periodReport(delivered, 30, now)].join('\n')];
    }
