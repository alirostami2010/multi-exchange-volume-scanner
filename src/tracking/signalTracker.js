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
  if (item.grade === 'A+') return true;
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

  if (isStrongSignal(candidate)) {
    return true;
  }

  const activeWeakCount = activeSignals.filter(s => !isStrongSignal(s)).length;
  if (activeWeakCount >= MAX_WEAK_SIGNALS) {
    return false;
  }

  return true;
}

export function createSignal(candidate, strategy, config = {}) {
  const entry = candidate.side === 'LONG' ? candidate.entryHigh : candidate.entryLow;
  const targets = candidate.takeProfits.map(t => t.price);
  const proProtectionEnabled =
    String(strategy).includes('v7') ||
    String(strategy).includes('v8') ||
    String(strategy).includes('v9');

  const weights =
    targets.length === 3
      ? proProtectionEnabled
        ? [0.5, 0.3, 0.2]
        : [0.4, 0.4, 0.2]
      : targets.length === 2
      ? [0.5, 0.5]
      : [1];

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

  return {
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
    createdAt: new Date().toISOString(),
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
    observationComplete: false,
    dataIssue: null,
    resultNotified: false,
    liveAlertsSent: {},
    pendingLiveAlerts: [],
  };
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
  const exactBePrice = long ? signal.entry + costOffset : signal.entry - costOffset;

  // ۱. اگر TP2 زده شد، حد ضرر را بین TP1 و TP2 قفل کن
  if (signal.targetHits[1] != null && signal.targets[0] != null) {
    const midTp1Tp2 = (signal.targets[0] + signal.targets[1]) / 2;
    signal.activeStop = long
      ? Math.max(signal.activeStop ?? signal.stop, midTp1Tp2)
      : Math.min(signal.activeStop ?? signal.stop, midTp1Tp2);
    return;
  }

  // ۲. اگر TP1 زده شد:
  // اگر قیمت ۶۰٪ مسیر بین TP1 تا TP2 را هم طی کرد (مثل PEPE و HYPE)، حد ضرر را بیاور روی خودِ TP1!
  if (signal.targetHits[0] != null) {
    const tp1 = signal.targets[0];
    const tp2 = signal.targets[1];
    if (tp1 != null && tp2 != null) {
      const distTp1ToTp2 = Math.abs(tp2 - tp1);
      const favBeyondTp1 = long ? candle.high - tp1 : tp1 - candle.low;
      if (favBeyondTp1 >= distTp1ToTp2 * 0.58) {
        signal.activeStop = long
          ? Math.max(signal.activeStop ?? signal.stop, tp1)
          : Math.min(signal.activeStop ?? signal.stop, tp1);
        return;
      }
      if (favBeyondTp1 >= distTp1ToTp2 * 0.25) {
        signal.activeStop = long
          ? Math.max(signal.activeStop ?? signal.stop, exactBePrice)
          : Math.min(signal.activeStop ?? signal.stop, exactBePrice);
        return;
      }
    }

    const cushionStop = long
      ? signal.entry - signal.initialRisk * 0.18
      : signal.entry + signal.initialRisk * 0.18;

    signal.activeStop = long
      ? Math.max(signal.activeStop ?? signal.stop, cushionStop)
      : Math.min(signal.activeStop ?? signal.stop, cushionStop);
    return;
  }

  // ۳. قبل از لمس TP1: اگر قیمت تا ۷۵٪ مسیر TP1 پیش رفت (مثل INIT_USDT)، درجا معامله را ریسک‌فری کن!
  const tp1 = signal.targets[0];
  if (tp1 != null) {
    const dist = Math.abs(tp1 - signal.entry);
    const fav = long ? candle.high - signal.entry : signal.entry - candle.low;
    if (fav >= dist * 0.75) {
      signal.activeStop = long
        ? Math.max(signal.activeStop ?? signal.stop, exactBePrice)
        : Math.min(signal.activeStop ?? signal.stop, exactBePrice);
    }
  }
}

function queueLiveAlert(signal, key, text) {
  signal.liveAlertsSent ??= {};
  signal.pendingLiveAlerts ??= [];
  if (signal.liveAlertsSent[key]) return;
  signal.liveAlertsSent[key] = new Date().toISOString();
  signal.pendingLiveAlerts.push({ key, text });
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
  signal.exitTime = new Date(time * 1000).toISOString();
  signal.netPct = signal.realizedGrossPct - signal.estimatedCostsPct;
  signal.netR = signal.netPct / ((signal.initialRisk / signal.entry) * 100);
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
    const isBreakevenOrBetter =
      signal.proProtectionEnabled &&
      (signal.side === 'LONG' ? fill >= signal.entry * 0.999 : fill <= signal.entry * 1.001);
    const tag =
      (signal.targetHits[0] != null && signal.proProtectionEnabled) || isBreakevenOrBetter
        ? 'PROFIT_LOCK_STOP'
        : 'STOP';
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
    if (!['CLOSED', 'EXPIRED_NO_ENTRY'].includes(s.status)) 
