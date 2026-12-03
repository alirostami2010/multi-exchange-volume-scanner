import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { requestGate, closedCandles, positive, round, normalizeCandle } from '../services/gate.js';
import { indicators } from '../scanner/marketScanner.js';

const FILE = path.resolve(process.cwd(), 'data', 'signal-state.json');
const MINUTE = 60, DAY = 86400;
const MAX_WEAK = 6, STRONG_THRESHOLD = 65;

export const EVALUATION = Object.freeze({
  version: 'paper-fixed-stop-v2',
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
      throw new Error('Invalid schema');
    }
    for (const s of Object.values(state.signals)) {
      if (s.status === 'PENDING_DELIVERY') {
        s.status = 'DELIVERY_UNKNOWN';
        s.deliveryNote = 'Previous run ended early';
      }
      s.liveAlertsSent ??= {};
      s.pendingLiveAlerts ??= [];
      s.alertHistory ??= [];
      s.activeStop ??= s.stop;
    }
    return state;
  } catch (e) {
    if (e.code === 'ENOENT') return emptyState();
    throw e;
  }
}

export async function saveSignalState(state) {
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  state.updatedAt = new Date().toISOString();
  const t = FILE + '.tmp';
  await fs.writeFile(t, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(t, FILE);
}

const hash = v => createHash('sha256').update(v).digest('hex');
export const strategyKey = (v, c) => v + '-' + hash(JSON.stringify(c)).slice(0, 10);
export const signalId = (c, s) => hash([s, c.symbol, c.side, c.triggerCandleTime].join('|')).slice(0, 24);

export function isStrongSignal(item) {
  if (!item) return false;
  if (item.stage === 'STRUCTURAL_ENTRY') return true;
  if (String(item.setup || '').startsWith('STRUCTURAL_')) return true;
  if (item.grade === 'A+' || item.grade === 'A') return true;
  if (Number(item.score ?? item.pivotScore ?? 0) >= STRONG_THRESHOLD) return true;
  if ((item.entryChecklist?.passedCount ?? 0) >= 4) return true;
  return false;
}

export function canRegister(state, candidate, strategy) {
  const id = signalId(candidate, strategy);
  if (state.signals[id]) return false;
  const active = Object.values(state.signals).filter(s =>
    ['PENDING_DELIVERY', 'PENDING_ENTRY', 'OPEN'].includes(s.status)
  );
  if (active.some(s => s.symbol === candidate.symbol && s.side === candidate.side)) return false;
  if (isStrongSignal(candidate)) return true;
  return active.filter(s => !isStrongSignal(s)).length < MAX_WEAK;
}

export function appendLog(signal, key, text, toTelegram = false, timeIso = null) {
  signal.alertHistory ??= [];
  signal.pendingLiveAlerts ??= [];
  signal.liveAlertsSent ??= {};
  const clean = String(text).trim();
  const last = signal.alertHistory.at(-1);
  if (last && (last.text === clean || last.key === key)) return false;
  const ts = timeIso || new Date().toISOString();
  signal.alertHistory.push({ key, text: clean, time: ts });

  if (toTelegram && !signal.liveAlertsSent[key]) {
    signal.liveAlertsSent[key] = ts;
    signal.pendingLiveAlerts.push({ key, text: clean, time: ts });
  }
  return true;
}

export function createSignal(candidate, strategy, config = {}) {
  const entry = candidate.side === 'LONG' ? candidate.entryHigh : candidate.entryLow;
  const targets = (candidate.takeProfits || []).map(t => t.price);
  const weights = targets.length === 3 ? [0.5, 0.3, 0.2] : targets.length === 2 ? [0.5, 0.5] : [1];

  if (!positive(entry) || !positive(candidate.stopLoss) || targets.length < 1 || !targets.every(positive)) {
    throw new Error('Invalid levels for signal creation');
  }

  const long = candidate.side === 'LONG';
  if ((long ? candidate.stopLoss >= entry : candidate.stopLoss <= entry)) {
    throw new Error('Invalid stop placement');
  }

  const now = new Date().toISOString();
  const sig = {
    id: signalId(candidate, strategy),
    symbol: candidate.symbol,
    side: candidate.side,
    strategy,
    strategyConfig: config,
    evaluationVersion: EVALUATION.version,
    evaluation: { ...EVALUATION },
    proProtectionEnabled: true,
    isStrong: isStrongSignal(candidate),
    signalType: candidate.signalType || 'STRUCTURAL',
    stage: candidate.stage || 'STRUCTURAL_ENTRY',
    entryChecklist: candidate.entryChecklist ?? null,
    strengthVsBtc: candidate.strengthVsBtc ?? null,
    relativeToBtc6hPct: candidate.relativeToBtc6hPct ?? null,
    pivotScore: candidate.pivotScore ?? candidate.score ?? null,
    createdAt: now,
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
    score: candidate.score || candidate.pivotScore,
    setup: candidate.setup,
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

  appendLog(sig, 'ISSUED', `📡 صدور 🟣 ساختاری | ${candidate.statusLabel ?? sig.setup}`, false, now);
  return sig;
}

export function markDelivered(signal, delivery) {
  signal.sentAt = delivery.confirmedAt;
  signal.messageIds = delivery.messageIds;
  signal.status = 'PENDING_ENTRY';
  const sec = Date.parse(signal.sentAt) / 1000;
  signal.nextMinute = Math.ceil(sec / MINUTE) * MINUTE;
  if (signal.nextMinute + MINUTE > Date.parse(signal.validUntil) / 1000) {
    signal.status = 'EXPIRED_NO_ENTRY';
    signal.exitTime = signal.sentAt;
    signal.observationComplete = true;
  }
}

const dir = (s, p) => ((s.side === 'LONG' ? p - s.entry : s.entry - p) / s.entry) * 100;
const effStop = s => (s.proProtectionEnabled && positive(s.activeStop) ? s.activeStop : s.stop);

function touchesStop(signal, candle) {
  const sp = effStop(signal);
  if (!signal.proProtectionEnabled) return signal.side === 'LONG' ? candle.low <= sp : candle.high >= sp;
  const init = Math.abs(sp - signal.stop) < 1e-8;
  const buf = init ? signal.initialRisk * 0.35 : 0;

  if (signal.side === 'LONG') {
    if (candle.low > sp) return false;
    if (candle.close <= sp || candle.low <= sp - buf) return true;
    signal.survivedWickCount = (signal.survivedWickCount ?? 0) + 1;
    return false;
  } else {
    if (candle.high < sp) return false;
    if (candle.close >= sp || candle.high >= sp + buf) return true;
    signal.survivedWickCount = (signal.survivedWickCount ?? 0) + 1;
    return false;
  }
}

const crossStopOpen = (s, c) => (s.side === 'LONG' ? c.open <= effStop(s) : c.open >= effStop(s));
const tgtTouch = (s, c, p) => (s.side === 'LONG' ? c.high >= p : c.low <= p);
const tgtOpen = (s, c, p) => (s.side === 'LONG' ? c.open >= p : c.open <= p);

function updateTrail(signal, candle) {
  if (!signal.proProtectionEnabled) return;
  const long = signal.side === 'LONG';
  const co = signal.entry * 0.002;
  const be = long ? signal.entry + co : signal.entry - co;

  if (signal.targetHits[1] != null && signal.targets[0] != null) {
    const mid = (signal.targets[0] + signal.targets[1]) / 2;
    signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, mid) : Math.min(signal.activeStop ?? signal.stop, mid);
    return;
  }

  if (signal.targetHits[0] != null) {
    const tp1 = signal.targets[0], tp2 = signal.targets[1];
    if (tp1 && tp2) {
      const d = Math.abs(tp2 - tp1);
      const f = long ? candle.high - tp1 : tp1 - candle.low;
      if (f >= d * 0.58) {
        signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, tp1) : Math.min(signal.activeStop ?? signal.stop, tp1);
        return;
      }
      if (f >= d * 0.25) {
        signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, be) : Math.min(signal.activeStop ?? signal.stop, be);
        return;
      }
    }
    const cush = long ? signal.entry - signal.initialRisk * 0.18 : signal.entry + signal.initialRisk * 0.18;
    signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, cush) : Math.min(signal.activeStop ?? signal.stop, cush);
    return;
  }

  const tp1 = signal.targets[0];
  if (tp1) {
    const d = Math.abs(tp1 - signal.entry);
    const f = long ? candle.high - signal.entry : signal.entry - candle.low;
    if (f >= d * 0.75) {
      signal.activeStop = long ? Math.max(signal.activeStop ?? signal.stop, be) : Math.min(signal.activeStop ?? signal.stop, be);
    }
  }
}

function recExit(s, p, f, r, t) {
  const q = Math.min(s.remaining, f);
  if (!(q > 0)) return;
  const g = dir(s, p) * q;
  const cr = s.evaluation.feeRate + s.evaluation.slippageRate;
  const c = cr * (1 + p / s.entry) * 100 * q;
  s.realizedGrossPct += g;
  s.estimatedCostsPct += c;
  s.remaining = Math.max(0, s.remaining - q);
  s.exits.push({ time: new Date(t * 1000).toISOString(), price: p, fraction: q, reason: r, grossPct: g, costPct: c });
}

function diagnose(s) {
  const hits = (s.targetHits || []).map((t, i) => (t ? i + 1 : null)).filter(Boolean);
  const ht = hits.length ? Math.max(...hits) : 0;
  const tp1 = s.targets?.[0];
  const tp1P = tp1 && s.entry ? Math.abs(((tp1 - s.entry) / s.entry) * 100) : 1.5;
  const mfe = Number(s.observedMfePct || 0), obs = Number(s.observationMfePct || 0);
  const hold = s.entryTime && s.exitTime ? Math.max(1, Math.round((Date.parse(s.exitTime) - Date.parse(s.entryTime)) / 60000)) : 0;

  if (s.status === 'EXPIRED_NO_ENTRY') return { title: '🚫 کنسل', why: 'قیمت به محدوده ورود نرسید.', lesson: '💡 مهلت ورود تمام شد.' };
  if (s.exitReason === 'ALL_TARGETS' || ht === 3) return { title: '🚀 فول‌تارگت 🟣 ساختاری', why: 'هر ۳ هدف زده شد؛ شکار دقیق نقدینگی کف/سقف.', lesson: '💎 واکنش بی‌نقص به پیوت ساختاری.' };
  if (ht >= 1 && Number(s.netPct) >= 0) return { title: `✅ سودده 🟣 ساختاری (TP${ht})`, why: `به TP${ht} رسید و سود معامله با تریلینگ حفظ شد.`, lesson: '💡 قفل سود و انتقال استاپ مانع ضرر شد.' };
  if (ht >= 1) return { title: '🎯 TP1 زده ولی برگشت', why: 'به TP1 رسید اما شتاب ادامه روند کاهش یافت.', lesson: '🔧 در نسخه‌های جدید ریسک‌فری خودکار فعال است.' };
  if (obs >= tp1P * 0.95) return { title: '🪤 استاپ‌هانت 🟣 ساختاری', why: `استاپ خورد ولی بعداً تا +${obs.toFixed(2)}% در جهت پیش‌بینی حرکت کرد.`, lesson: '🔧 واکنش قیمت دقیق بود اما شدوی نقدینگی عمیق‌تر شد.' };
  if (mfe >= tp1P * 0.6) return { title: '⚠️ نزدیک TP1', why: `تا +${mfe.toFixed(2)}% رشد کرد ولی به تارگت کامل نرسید.`, lesson: '💡 خروج پله‌ای در شرایط مومنتوم ضعیف توصیه می‌شود.' };
  if (hold <= 22) return { title: '⚡ نوسان معکوس سریع', why: `در ${hold} دقیقه اول با نوسان ناگهانی استاپ فعال شد.`, lesson: '💡 اخبار مارکت و کندل‌های بیت‌کوین را بررسی کنید.' };
  return { title: '🛑 حد ضرر 🟣 ساختاری', why: 'سطح ساختاری شکسته شد و تثبیت نداد.', lesson: '💡 به هم‌سویی با بیت‌کوین توجه ویژه داشته باشید.' };
}

function finalize(s, reason, time) {
  s.status = 'CLOSED';
  s.exitReason = reason;
  s.exitTime = new Date(time * 1000).toISOString();
  s.netPct = s.realizedGrossPct - s.estimatedCostsPct;
  s.netR = s.netPct / ((s.initialRisk / s.entry) * 100);
  s.diagnosis = diagnose(s);
  const sg = s.netPct >= 0 ? '+' : '';
  appendLog(s, 'FINAL_' + reason, `🏁 ${s.diagnosis.title} | ${sg}${s.netPct.toFixed(2)}% | ${s.diagnosis.why}`, false, s.exitTime);
}

function ambiguous(s, r, t) {
  s.status = 'AMBIGUOUS';
  s.ambiguityReason = r;
  s.exitTime = new Date(t * 1000).toISOString();
  s.netPct = null;
  s.netR = null;
}

function obsPrice(s, c) {
  const fp = s.side === 'LONG' ? c.high : c.low;
  const ap = s.side === 'LONG' ? c.low : c.high;
  const f = Math.max(0, dir(s, fp));
  const a = Math.max(0, -dir(s, ap));
  s.observationMfePct = Math.max(s.observationMfePct, f);
  const ft = s.targets.at(-1);
  const b = s.side === 'LONG' ? ((fp - ft) / ft) * 100 : ((ft - fp) / ft) * 100;
  s.beyondFinalTargetPct = Math.max(s.beyondFinalTargetPct, b, 0);
  return { f, a };
}

export function processCandle(signal, candle) {
  const end = candle.time + MINUTE, exp = Date.parse(signal.validUntil) / 1000;
  let entered = false;

  if (signal.status === 'PENDING_ENTRY') {
    if (end > exp) {
      signal.status = 'EXPIRED_NO_ENTRY';
      signal.exitTime = new Date(exp * 1000).toISOString();
      signal.observationComplete = true;
      signal.diagnosis = diagnose(signal);
      return;
    }
    const maxE = Math.max(signal.entryLow ?? signal.entry, signal.entryHigh ?? signal.entry);
    const minE = Math.min(signal.entryLow ?? signal.entry, signal.entryHigh ?? signal.entry);
    const touched = candle.low <= maxE && candle.high >= minE;

    if (!touched) return;
    signal.entryTime = new Date(end * 1000).toISOString();
    signal.entryCandleTime = candle.time;
    signal.holdUntil = end + signal.evaluation.maxHoldSeconds;
    signal.observeUntil = end + signal.evaluation.observationSeconds;
    signal.status = 'OPEN';
    entered = true;

    if (signal.targets.some(t => tgtTouch(signal, candle, t)) || touchesStop(signal, candle)) {
      ambiguous(signal, 'ENTRY_AND_EXIT_LEVEL_IN_SAME_MINUTE', end);
    }
    return;
  }

  if (!signal.entryTime || entered) return;
  if (candle.time >= signal.observeUntil) {
    signal.observationComplete = true;
    return;
  }

  const mv = obsPrice(signal, candle);
  if (signal.status !== 'OPEN') {
    if (end >= signal.observeUntil) signal.observationComplete = true;
    return;
  }

  if (crossStopOpen(signal, candle)) {
    const tag = signal.targetHits[0] != null ? 'PROFIT_LOCK_STOP' : 'STOP_GAP';
    recExit(signal, candle.open, signal.remaining, tag, candle.time);
    finalize(signal, tag, candle.time);
    return;
  }

  for (let i = 0; i < signal.targets.length; i++) {
    if (signal.targetHits[i] == null && tgtOpen(signal, candle, signal.targets[i])) {
      signal.targetHits[i] = new Date(candle.time * 1000).toISOString();
      recExit(signal, signal.targets[i], signal.weights[i], 'TP' + (i + 1), candle.time);
      updateTrail(signal, candle);
    }
  }

  if (signal.remaining < 1e-9) {
    finalize(signal, 'ALL_TARGETS', candle.time);
    return;
  }

  const ph = signal.targets.map((p, i) => ({ p, i })).filter(x => signal.targetHits[x.i] == null && tgtTouch(signal, candle, x.p));
  const sh = touchesStop(signal, candle);

  if (sh && ph.length) {
    ambiguous(signal, 'STOP_AND_TARGET_IN_SAME_MINUTE', end);
    return;
  }

  if (sh) {
    const f = effStop(signal);
    const isBe = signal.side === 'LONG' ? f >= signal.entry * 0.999 : f <= signal.entry * 1.001;
    const tag = (signal.targetHits[0] != null) || isBe ? 'PROFIT_LOCK_STOP' : 'STOP';
    recExit(signal, f, signal.remaining, tag, end);
    finalize(signal, tag, end);
    return;
  }

  for (const { p, i } of ph) {
    signal.targetHits[i] = new Date(end * 1000).toISOString();
    recExit(signal, p, signal.weights[i], 'TP' + (i + 1), end);
  }

  updateTrail(signal, candle);
  if (signal.remaining < 1e-9) {
    finalize(signal, 'ALL_TARGETS', end);
    return;
  }

  signal.observedMfePct = Math.max(signal.observedMfePct, mv.f);
  signal.observedMaePct = Math.max(signal.observedMaePct, mv.a);

  if (end >= signal.holdUntil) {
    recExit(signal, candle.close, signal.remaining, 'TIME_EXIT', end);
    finalize(signal, 'TIME_EXIT', end);
  }

  if (end >= signal.observeUntil) signal.observationComplete = true;
}

async function auditPostMortem(state, nowSec) {
  const list = Object.values(state.signals).filter(s => {
    if (!['CLOSED', 'EXPIRED_NO_ENTRY'].includes(s.status)) return false;
    const base = Date.parse(s.exitTime || s.createdAt) / 1000;
    return Number.isFinite(base) && !s.postMortem?.complete && nowSec - base >= 900;
  });

  for (const sig of list.slice(0, 10)) {
    try {
      const st = Math.floor(Date.parse(sig.createdAt) / 1000 / 900) * 900;
      const raw = await requestGate('candlesticks', {
        contract: sig.symbol,
        interval: '15m',
        from: st,
        to: Math.min(Math.floor(nowSec), st + 192 * 900),
      });
      const candles = closedCandles(raw, 900, nowSec);
      if (candles.length < 2) continue;

      const long = sig.side === 'LONG';
      const exSec = Date.parse(sig.exitTime || sig.createdAt) / 1000;
      const post = candles.filter(c => c.time + 900 >= exSec);
      if (!post.length) continue;

      const hi = Math.max(...post.map(c => c.high)), lo = Math.min(...post.map(c => c.low));
      const reached = (sig.targets || []).map(tp => (long ? hi >= tp : lo <= tp));
      const hTp = reached.lastIndexOf(true) + 1;
      const worst = long ? lo : hi;
      const over = long ? Math.max(0, sig.stop - worst) : Math.max(0, worst - sig.stop);
      const overR = sig.initialRisk > 0 ? round(over / sig.initialRisk, 2) : 0;

      sig.postMortem = {
        auditedAt: new Date().toISOString(),
        complete: (nowSec - exSec) / 3600 >= 18 || hTp === sig.targets.length,
        highestTpReached: Math.max(hTp, sig.targetHits?.[0] != null ? 1 : 0),
        overshootR: overR,
        structureIntact: overR <= 0.95,
        stopHuntedThenWon: sig.status === 'CLOSED' && (sig.targetHits?.[0] != null || (hTp >= 1 && overR <= 0.95)),
        missedEntryThenWon: sig.status === 'EXPIRED_NO_ENTRY' && hTp >= 1 && !(long ? lo <= sig.stop : hi >= sig.stop),
      };
      sig.diagnosis = diagnose(sig);
    } catch {}
  }
}

async function evalHealth(signal, nowSec) {
  if (!['PENDING_ENTRY', 'OPEN'].includes(signal.status)) return;
  try {
    const raw = await requestGate('candlesticks', { contract: signal.symbol, interval: '15m', limit: 65 });
    const c15 = closedCandles(raw, 900, nowSec);
    if (c15.length < 25) return;

    const calc = indicators(c15);
    const last = calc.at(-1), prev = calc.at(-2);
    const cp = last.close, long = signal.side === 'LONG';
    const pnl = round(dir(signal, cp), 2);
    const sg = pnl >= 0 ? '+' : '';

    if (signal.status === 'PENDING_ENTRY') return;

    // ارسال اعلان تلگرام برای هر تارگت
    for (let i = 0; i < signal.targets.length - 1; i++) {
      if (signal.targetHits[i] != null) {
        appendLog(
          signal,
          'TP_HIT_' + (i + 1),
          `✅ TP${i + 1} زده شد (${signal.targets[i]}) | سیو سود | استاپ: ${round(effStop(signal), 6)}`,
          true,
          signal.targetHits[i]
        );
      }
    }

    const tp1 = signal.targets[0];
    const dTp1 = Math.abs(tp1 - signal.entry);
    const gD = long ? cp - signal.entry : signal.entry - cp;

    if (signal.targetHits[0] == null && gD >= dTp1 * 0.65 && gD < dTp1) {
      const stall = long ? last.close < last.open : last.close > last.open;
      if (stall) {
        appendLog(signal, 'TP1_WEAK', `⚠️ کاهش شتاب نزدیک TP1 (${sg}${pnl}%)؛ سیو سود توصیه می‌شود.`, true);
      } else if (gD >= dTp1 * 0.78) {
        appendLog(signal, 'TP1_NEAR', `🔥 بسیار نزدیک TP1 (${sg}${pnl}%)؛ ریسک‌فری فعال.`, true);
      }
    }

    // خروج اضطراری در صورت نقض کامل ساختار
    const aD = long ? signal.entry - cp : cp - signal.entry;
    if (signal.targetHits[0] == null && aD >= signal.initialRisk * 0.65 && aD < signal.initialRisk * 0.95) {
      const broken = long ? last.close < (last.ema20 || last.close) && (last.rsi || 50) < 38 : last.close > (last.ema20 || last.close) && (last.rsi || 50) > 62;
      if (broken) {
        appendLog(signal, 'EMERGENCY', `🛑 هشدار اضطراری #${signal.symbol} (${sg}${pnl}%): ساختار سقف/کف نقض شد!`, true);
      }
    }
  } catch {}
}

function trackNeeded(s) {
  return (
    s.status === 'PENDING_ENTRY' ||
    s.status === 'OPEN' ||
    Boolean(s.entryTime && !s.observationComplete && ['CLOSED', 'AMBIGUOUS'].includes(s.status))
  );
}

async function updateOne(signal, nowSec) {
  if (!trackNeeded(signal)) return;
  const prev = signal.status;
  const cEnd = Math.floor(nowSec / MINUTE) * MINUTE;

  for (let pg = 0; pg < EVALUATION.maxPagesPerSignalPerRun; pg++) {
    const from = signal.nextMinute;
    if (!Number.isFinite(from)) throw new Error('Missing cursor');

    const hz = signal.entryTime
      ? signal.observeUntil
      : Math.floor(Date.parse(signal.validUntil) / 1000 / MINUTE) * MINUTE;
    const until = Math.min(cEnd, hz, from + 500 * MINUTE);

    if (from >= until) {
      if (signal.status === 'PENDING_ENTRY' && cEnd >= hz) {
        signal.status = 'EXPIRED_NO_ENTRY';
        signal.exitTime = signal.validUntil;
        signal.observationComplete = true;
        signal.diagnosis = diagnose(signal);
      } else if (signal.entryTime && from >= signal.observeUntil) {
        signal.observationComplete = true;
      }
      break;
    }

    const raw = await requestGate('candlesticks', { contract: signal.symbol, interval: '1m', from, to: until - 1 });
    const candles = closedCandles(raw, MINUTE, nowSec).filter(c => c.time >= from && c.time < until);
    const byT = new Map(candles.map(c => [c.time, c]));

    for (let t = from; t < until; t += MINUTE) {
      const c = byT.get(t);
      if (!c) {
        signal.dataIssue = { type: 'MISSING_MINUTE', time: new Date(t * 1000).toISOString() };
        return;
      }
      processCandle(signal, c);
      signal.nextMinute = t + MINUTE;
      signal.dataIssue = null;
      if (!trackNeeded(signal)) break;
    }
  }

  if (prev === 'PENDING_ENTRY' && signal.status === 'OPEN') {
    appendLog(
      signal,
      'ENTRY',
      `🎯 ورود فعال شد: ${signal.entry} | استاپ: ${signal.stop} | اهداف: ${signal.targets.join(' → ')}`,
      true,
      signal.entryTime
    );
  }

  if (['PENDING_ENTRY', 'OPEN'].includes(signal.status)) {
    await evalHealth(signal, nowSec);
  }
}

export async function updateTrackedSignals(state) {
  const now = Date.now() / 1000;
  for (const s of Object.values(state.signals)) {
    try {
      await updateOne(s, now);
    } catch (e) {
      s.dataIssue = { type: 'FETCH_ERROR', message: e.message };
    }
    await saveSignalState(state);
  }
  await auditPostMortem(state, now);
  await saveSignalState(state);
}

export function resultMessage(signal) {
  const d = signal.diagnosis ?? diagnose(signal);
  const lines = [
    `📋 ${d.title}`,
    `#${signal.symbol} | ${signal.side} | 🟣 ساختاری`,
  ];

  if (signal.status === 'EXPIRED_NO_ENTRY') {
    lines.push('⏳ منقضی بدون لمس محدوده ورود.');
  } else if (signal.status === 'AMBIGUOUS') {
    lines.push('⚠️ نتیجه معامله مبهم (کندل هم‌زمان).');
  } else {
    const sg = (signal.netPct ?? 0) >= 0 ? '+' : '';
    lines.push(`💰 بازده خالص: ${sg}${(signal.netPct ?? 0).toFixed(2)}% (${sg}${(signal.netR ?? 0).toFixed(2)}R)`);
    lines.push('🎯 اهداف: ' + signal.targetHits.map((t, i) => `T${i + 1}${t ? ' ✓' : ' —'}`).join(' | '));
    lines.push('━━━━━━━━━━━━━━━━━━');
    lines.push(`🔬 ${d.why}`);
    if (d.lesson) lines.push(d.lesson);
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
    `بازه: ${days} روز | ثبت: ${issued.length} | بسته: ${closed.length}`,
    `✅ معاملات سودده: ${wins.length} (${pct(wins.length, closed.length)})`,
    `❌ فعال شدن حد ضرر: ${losses.length} (${pct(losses.length, closed.length)})`,
    `🟣 نرخ موفقیت سقف/کف: ${wins.length}/${closed.length} (${pct(wins.length, closed.length)})`,
  ].join('\n');
}

export function performanceMessages(state, now = Date.now()) {
  const d = Object.values(state.signals).filter(s => s.sentAt);
  if (!d.length) return ['📊 گزارش عملکرد شکار سقف/کف ساختاری\nهنوز معامله‌ای نهایی نشده است.'];
  return [
    [
      '📊 گزارش جامع عملکرد شکار سقف و کف ساختاری',
      periodReport(d, 7, now),
      '━━━━━━━━━━━━━━━━━━',
      periodReport(d, 30, now),
    ].join('\n'),
  ];
}
