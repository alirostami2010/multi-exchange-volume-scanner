/**
 * src/scripts/run15mSignalScan.js
 *
 * Focused 15-minute signal scanner.
 *
 * This scanner does NOT modify or influence the leader scanner.
 * It reads the current leaders from relative-strength-leaders.json
 * and only analyzes the shortlist with the 15-minute timeframe.
 *
 * Additionally, it produces data/leaders-15m-charts.json so the
 * web dashboard can draw a large 15-minute chart inside every
 * leader card, showing:
 *   - price and BTC in cumulative form
 *   - relative strength
 *   - acceleration of relative strength
 *   - volume with its own speed
 *
 * Output files:
 *   - data/signals-15m.json         (signals, stats, dailyReports)
 *   - data/leaders-15m-charts.json  (chart data per leader + BTC)
 */

import fs from 'node:fs';
import path from 'node:path';

const GATE_BASE_URL =
  'https://api.gateio.ws/api/v4';

const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 1200;
const MAX_RETRY_DELAY_MS = 15000;

const CANDLE_CONCURRENCY = 4;
const CANDLE_DELAY_MS = 180;
const ASSET_BATCH_SIZE = 4;

const CANDLE_LIMIT_15M = 96;
const WINDOW_SIZE = 32;
const MIN_CANDLES_FOR_PATTERN = 40;
const VOLUME_AVG_PERIOD = 20;
const MIN_CORRECTION_DROP_RATIO = 0.30;
const MIN_RR_RATIO = 1.2;
const SL_ATR_BUFFER = 0.3;
const MIN_SL_DISTANCE_ATR = 0.3;
const MIN_TP_DISTANCE_ATR = 0.5;
const ATR_PERIOD = 14;
const SIGNAL_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MIN_HOURS_BETWEEN_SIGNALS = 1;
const INVALIDATE_CONSECUTIVE_CANDLES = 2;
const MAX_SIGNALS_PER_SCAN = 20;
const MONITORING_EVENT_INTERVAL_MS = 60 * 60 * 1000;
const DAILY_REPORT_RETENTION_DAYS = 90;

const CHARTS_CANDLE_LIMIT = 48;

const DATA_DIR = path.resolve('data');
const LEADERS_FILE = path.join(
  DATA_DIR,
  'relative-strength-leaders.json'
);
const OUTPUT_FILE = path.join(
  DATA_DIR,
  'signals-15m.json'
);
const CHARTS_FILE = path.join(
  DATA_DIR,
  'leaders-15m-charts.json'
);

const TF_MS = {
  '15m': 15 * 60 * 1000
};

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sleep(ms) {
  return new Promise(
    resolve => setTimeout(resolve, ms)
  );
}

function safeNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function atomicWriteJson(filePath, value) {
  ensureDir(filePath);
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(
    tempPath,
    JSON.stringify(value, null, 2),
    'utf8'
  );
  fs.renameSync(tempPath, filePath);
}

function atomicWriteCompactJson(filePath, value) {
  ensureDir(filePath);
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(
    tempPath,
    JSON.stringify(value),
    'utf8'
  );
  fs.renameSync(tempPath, filePath);
}

function readJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function getRetryAfterMs(response, attempt) {
  const retryAfter =
    response?.headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
    const dateValue = Date.parse(retryAfter);
    if (Number.isFinite(dateValue)) {
      const delay = dateValue - Date.now();
      if (delay > 0) {
        return Math.min(delay, MAX_RETRY_DELAY_MS);
      }
    }
  }
  return Math.min(
    BASE_RETRY_DELAY_MS * 2 ** (attempt - 1),
    MAX_RETRY_DELAY_MS
  );
}

async function gateFetch(endpoint, params = {}, retries = MAX_RETRIES) {
  const url = new URL(`${GATE_BASE_URL}${endpoint}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      url.searchParams.append(key, String(value));
    }
  });

  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS
    );

    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'Signal15mScanner/1.0'
        },
        signal: controller.signal
      });

      if (!response.ok) {
        const error = new Error(
          `Gate API Error ${response.status}: ${response.statusText}`
        );
        error.status = response.status;
        error.response = response;
        lastError = error;

        const retryable =
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500;

        if (!retryable || attempt >= retries) {
          throw error;
        }

        const delay = getRetryAfterMs(response, attempt);
        console.warn(
          `[15M] ${response.status}; retry ${attempt}/${retries - 1} in ${delay}ms`
        );
        await sleep(delay);
        continue;
      }

      return await response.json();
    } catch (error) {
      lastError = error;
      const status = error?.status ?? null;
      const retryable =
        error?.name === 'AbortError' ||
        status === 408 ||
        status === 429 ||
        status >= 500;

      if (!retryable || attempt >= retries) {
        throw error;
      }

      const delay = Math.min(
        BASE_RETRY_DELAY_MS * 2 ** (attempt - 1),
        MAX_RETRY_DELAY_MS
      );
      console.warn(
        `[15M] ${error.message}; retry ${attempt}/${retries - 1} in ${delay}ms`
      );
      await sleep(delay);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw (
    lastError ??
    new Error(`Gate API request failed: ${endpoint}`)
  );
}

function normalizeCandle(candle) {
  if (Array.isArray(candle)) {
    return {
      time: Number(candle[0]),
      volume: Number(candle[1]),
      close: Number(candle[2]),
      high: Number(candle[3]),
      low: Number(candle[4]),
      open: Number(candle[5])
    };
  }
  return {
    time: Number(candle?.t ?? candle?.time ?? 0),
    volume: Number(candle?.v ?? candle?.volume ?? 0),
    close: Number(candle?.c ?? candle?.close ?? 0),
    high: Number(candle?.h ?? candle?.high ?? 0),
    low: Number(candle?.l ?? candle?.low ?? 0),
    open: Number(candle?.o ?? candle?.open ?? 0)
  };
}

function normalizeCandles(rawCandles) {
  if (!Array.isArray(rawCandles)) return [];
  return rawCandles
    .map(normalizeCandle)
    .filter(candle => candle.time > 0 && candle.close > 0)
    .sort((a, b) => a.time - b.time);
}

let activeCandleRequests = 0;
const pendingResolvers = [];

async function acquireSlot() {
  if (activeCandleRequests < CANDLE_CONCURRENCY) {
    activeCandleRequests++;
    return;
  }
  await new Promise(
    resolve => pendingResolvers.push(resolve)
  );
  activeCandleRequests++;
}

function releaseSlot() {
  activeCandleRequests = Math.max(
    0,
    activeCandleRequests - 1
  );
  const next = pendingResolvers.shift();
  if (next) next();
}

async function fetch15mCandles(symbol) {
  await acquireSlot();

  try {
    const raw = await gateFetch(
      '/futures/usdt/candlesticks',
      {
        contract: symbol,
        interval: '15m',
        limit: CANDLE_LIMIT_15M
      }
    );
    return normalizeCandles(raw);
  } catch (error) {
    console.warn(
      `[15M] Candle fetch failed: ${symbol} - ${error.message}`
    );
    return [];
  } finally {
    await sleep(CANDLE_DELAY_MS);
    releaseSlot();
  }
}

function computeATR(candles, period = ATR_PERIOD) {
  if (candles.length < period + 1) return 0;
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1];
    const cur = candles[i];
    ranges.push(
      Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close)
      )
    );
  }
  const recent = ranges.slice(-period);
  return average(recent);
}

function getStrengthValue(relRet, direction) {
  return direction === 'LONG' ? relRet : -relRet;
}

function buildAlignedSeries(altCandles, btcCandles) {
  if (
    !Array.isArray(altCandles) ||
    !Array.isArray(btcCandles) ||
    altCandles.length < 2 ||
    btcCandles.length < 2
  ) {
    return [];
  }

  const btcTimeIndex = new Map();
  btcCandles.forEach((candle, index) => {
    btcTimeIndex.set(candle.time, index);
  });

  const aligned = [];

  for (let i = 1; i < altCandles.length; i++) {
    const alt = altCandles[i];
    const altPrev = altCandles[i - 1];
    const btcIdx = btcTimeIndex.get(alt.time);
    if (btcIdx === undefined || btcIdx < 1) continue;

    const btc = btcCandles[btcIdx];
    const btcPrev = btcCandles[btcIdx - 1];
    if (!btcPrev || !altPrev.close) continue;

    const altRet =
      (alt.close - altPrev.close) / altPrev.close;
    const btcRet =
      (btc.close - btcPrev.close) / btcPrev.close;
    const relRet = altRet - btcRet;

    aligned.push({
      time: alt.time,
      open: alt.open,
      high: alt.high,
      low: alt.low,
      close: alt.close,
      volume: alt.volume,
      altRet,
      btcRet,
      relRet
    });
  }

  return aligned;
}

function findPeakAgnostic(arr, start, end) {
  let bestIdx = -1;
  let bestVal = -Infinity;
  for (let i = start; i < end; i++) {
    if (arr[i] > bestVal) {
      bestVal = arr[i];
      bestIdx = i;
    }
  }
  return { idx: bestIdx, val: bestVal };
}

function findTroughAgnostic(arr, start, end) {
  let bestIdx = -1;
  let bestVal = Infinity;
  for (let i = start; i < end; i++) {
    if (arr[i] < bestVal) {
      bestVal = arr[i];
      bestIdx = i;
    }
  }
  return { idx: bestIdx, val: bestVal };
}

function detectCorrectionAndReturn(series, direction) {
  if (
    !Array.isArray(series) ||
    series.length < MIN_CANDLES_FOR_PATTERN
  ) {
    return { detected: false, reason: 'insufficient_series' };
  }

  const closed = series.slice(0, -1);

  if (closed.length < MIN_CANDLES_FOR_PATTERN - 1) {
    return { detected: false, reason: 'insufficient_closed' };
  }

  const window = closed.slice(-WINDOW_SIZE);

  if (window.length < 20) {
    return { detected: false, reason: 'insufficient_window' };
  }

  const strengths = window.map(candle =>
    getStrengthValue(candle.relRet, direction)
  );

  const volumeWindow = closed
    .slice(-VOLUME_AVG_PERIOD)
    .map(candle => candle.volume);
  const volumeAverage = average(volumeWindow);

  if (volumeAverage <= 0) {
    return { detected: false, reason: 'invalid_volume' };
  }

  const peakSearchEnd = Math.max(
    6,
    Math.floor(window.length * 0.72)
  );

  const peak = findPeakAgnostic(strengths, 2, peakSearchEnd);

  if (peak.idx === -1 || peak.val <= 0) {
    return { detected: false, reason: 'no_positive_peak' };
  }

  const trough = findTroughAgnostic(
    strengths,
    peak.idx + 1,
    window.length - 2
  );

  if (trough.idx === -1) {
    return { detected: false, reason: 'no_correction' };
  }

  const drop = peak.val - trough.val;
  const dropRatio = drop / Math.max(peak.val, 0.000001);

  if (dropRatio < MIN_CORRECTION_DROP_RATIO) {
    return {
      detected: false,
      reason: 'insufficient_correction_depth',
      dropRatio: Number(dropRatio.toFixed(3))
    };
  }

  const last = strengths[strengths.length - 1];
  const prev = strengths[strengths.length - 2];
  const prevPrev = strengths[strengths.length - 3] ?? prev;

  if (!(last > prev && last > 0)) {
    return { detected: false, reason: 'power_not_returning' };
  }

  const acceleration = (last - prev) - (prev - prevPrev);

  const lastVolume = window[window.length - 1].volume;
  const prevVolume = window[window.length - 2].volume;

  const volumeRatioLast = lastVolume / volumeAverage;
  const volumeRatioPrev = prevVolume / volumeAverage;

  const volumeConfirmed =
    volumeRatioLast >= 1.0 ||
    volumeRatioPrev >= 1.2 ||
    lastVolume > prevVolume * 1.15;

  if (!volumeConfirmed) {
    return {
      detected: false,
      reason: 'volume_not_confirmed',
      volumeRatioLast: Number(volumeRatioLast.toFixed(2))
    };
  }

  const peakCandle = window[peak.idx];
  const lastCandle = window[window.length - 1];

  const peakPrice =
    direction === 'LONG'
      ? peakCandle.high
      : peakCandle.low;

  const currentPrice = lastCandle.close;

  if (direction === 'LONG' && currentPrice >= peakPrice) {
    return { detected: false, reason: 'price_already_past_peak' };
  }

  if (direction === 'SHORT' && currentPrice <= peakPrice) {
    return { detected: false, reason: 'price_already_past_peak' };
  }

  const correctionSlice = window.slice(trough.idx, window.length);

  let correctionExtreme;
  if (direction === 'LONG') {
    correctionExtreme = Math.min(
      ...correctionSlice.map(candle => candle.low)
    );
  } else {
    correctionExtreme = Math.max(
      ...correctionSlice.map(candle => candle.high)
    );
  }

  const atr = computeATR(closed, ATR_PERIOD);

  if (atr <= 0) {
    return { detected: false, reason: 'invalid_atr' };
  }

  const entry = currentPrice;

  const stopLoss =
    direction === 'LONG'
      ? correctionExtreme - atr * SL_ATR_BUFFER
      : correctionExtreme + atr * SL_ATR_BUFFER;

  const target = peakPrice;
  const risk = Math.abs(entry - stopLoss);
  const reward = Math.abs(target - entry);

  if (risk <= 0) {
    return { detected: false, reason: 'invalid_risk' };
  }

  if (risk < atr * MIN_SL_DISTANCE_ATR) {
    return { detected: false, reason: 'stop_loss_too_tight' };
  }

  if (reward < atr * MIN_TP_DISTANCE_ATR) {
    return { detected: false, reason: 'target_too_close' };
  }

  const rrRatio = reward / risk;

  if (rrRatio < MIN_RR_RATIO) {
    return {
      detected: false,
      reason: 'rr_below_minimum',
      rrRatio: Number(rrRatio.toFixed(2))
    };
  }

  return {
    detected: true,
    entry,
    stopLoss,
    target,
    rrRatio,
    atr,
    peak: {
      strength: Number(peak.val.toFixed(6)),
      price: Number(peakPrice),
      time: new Date(peakCandle.time).toISOString(),
      index: peak.idx
    },
    correction: {
      strength: Number(trough.val.toFixed(6)),
      price: Number(correctionExtreme),
      time: new Date(window[trough.idx].time).toISOString(),
      dropRatio: Number(dropRatio.toFixed(3))
    },
    returnPhase: {
      currentStrength: Number(last.toFixed(6)),
      prevStrength: Number(prev.toFixed(6)),
      prevPrevStrength: Number(prevPrev.toFixed(6)),
      acceleration: Number(acceleration.toFixed(6)),
      volumeRatioLast: Number(volumeRatioLast.toFixed(3)),
      volumeRatioPrev: Number(volumeRatioPrev.toFixed(3))
    }
  };
}

function getRMultiple(signal, closePrice) {
  const entry = safeNumber(signal.entryPrice);
  const stop = safeNumber(signal.stopLoss);
  const close = safeNumber(closePrice);
  if (entry === 0 || stop === entry || close === null) return null;
  const initialRisk = Math.abs(entry - stop);
  if (initialRisk <= 0) return null;
  const direction = signal.direction === 'LONG' ? 1 : -1;
  return ((close - entry) * direction) / initialRisk;
}

function appendEvent(signal, event) {
  if (!Array.isArray(signal.events)) {
    signal.events = [];
  }
  signal.events.push(event);
}

function getLastEventTime(signal) {
  if (!Array.isArray(signal.events) || !signal.events.length) {
    return 0;
  }
  const last = signal.events[signal.events.length - 1];
  const time = new Date(last.time).getTime();
  return Number.isFinite(time) ? time : 0;
}

function checkSignalAgainstCandles(signal, candles) {
  if (!Array.isArray(candles) || candles.length === 0) {
    return null;
  }

  const entryTime = new Date(signal.entryTime).getTime();
  const target = safeNumber(signal.target);
  const stopLoss = safeNumber(signal.stopLoss);
  const direction = signal.direction;

  const newerCandles = candles.filter(
    candle => candle.time >= entryTime
  );

  if (newerCandles.length === 0) return null;

  for (const candle of newerCandles) {
    const isLong = direction === 'LONG';

    const tpHit = isLong
      ? candle.high >= target
      : candle.low <= target;

    const slHit = isLong
      ? candle.low <= stopLoss
      : candle.high >= stopLoss;

    if (tpHit && slHit) {
      return {
        status: 'HIT_SL',
        result: 'LOSS',
        price: stopLoss,
        time: new Date(candle.time).toISOString(),
        reason:
          'Both TP and SL were crossed in the same 15m candle. Conservatively treated as a loss.'
      };
    }

    if (tpHit) {
      return {
        status: 'HIT_TP',
        result: 'WIN',
        price: target,
        time: new Date(candle.time).toISOString(),
        reason: 'Target was reached within the 15m candle.'
      };
    }

    if (slHit) {
      return {
        status: 'HIT_SL',
        result: 'LOSS',
        price: stopLoss,
        time: new Date(candle.time).toISOString(),
        reason: 'Stop-loss was reached within the 15m candle.'
      };
    }
  }

  return null;
}

function checkInvalidation(signal, btcCandles, altCandles) {
  const series = buildAlignedSeries(altCandles, btcCandles);
  const entryTime = new Date(signal.entryTime).getTime();
  const relevant = series.filter(point => point.time > entryTime);

  if (relevant.length < 2) return null;

  const closed = relevant.slice(0, -1);

  if (closed.length < INVALIDATE_CONSECUTIVE_CANDLES) {
    return null;
  }

  const direction = signal.direction;
  const lastTwo = closed.slice(-INVALIDATE_CONSECUTIVE_CANDLES);
  const strengths = lastTwo.map(point =>
    getStrengthValue(point.relRet, direction)
  );

  const allWeakening = strengths.every(strength => strength <= 0);

  if (!allWeakening) return null;

  return {
    status: 'INVALIDATED',
    result: 'INVALIDATED',
    price: safeNumber(closed[closed.length - 1].close),
    time: new Date(closed[closed.length - 1].time).toISOString(),
    reason:
      'Relative strength reversed against the signal for two consecutive 15m candles.'
  };
}

function checkExpiry(signal) {
  const entryTime = new Date(signal.entryTime).getTime();
  if (!Number.isFinite(entryTime)) return null;

  const ageMs = Date.now() - entryTime;
  if (ageMs < SIGNAL_EXPIRY_MS) return null;

  return {
    status: 'EXPIRED',
    result: 'EXPIRED',
    price: null,
    time: new Date().toISOString(),
    reason: 'Signal expired after 24 hours without TP or SL.'
  };
}

function buildMonitoringEvent(signal, altCandles, btcCandles) {
  const last = getLastEventTime(signal);
  const now = Date.now();

  if (now - last < MONITORING_EVENT_INTERVAL_MS) return null;

  const series = buildAlignedSeries(altCandles, btcCandles);
  if (series.length < 2) return null;

  const lastClosed = series[series.length - 2];
  const direction = signal.direction;
  const strength = getStrengthValue(lastClosed.relRet, direction);

  const entry = safeNumber(signal.entryPrice);
  const target = safeNumber(signal.target);
  const stopLoss = safeNumber(signal.stopLoss);
  const price = safeNumber(lastClosed.close);

  const pnlPct =
    entry !== 0 && price !== null
      ? ((price - entry) / entry) * 100 *
        (direction === 'LONG' ? 1 : -1)
      : null;

  const distanceToTpPct =
    target !== 0 && price !== null
      ? ((Math.abs(target - price)) / Math.abs(target)) * 100
      : null;

  const distanceToSlPct =
    stopLoss !== 0 && price !== null
      ? ((Math.abs(stopLoss - price)) / Math.abs(stopLoss)) * 100
      : null;

  const description =
    strength > 0
      ? 'Relative strength remains in the signal direction.'
      : 'Relative strength is weakening.';

  return {
    time: new Date(lastClosed.time + TF_MS['15m']).toISOString(),
    type: 'MONITORING',
    description,
    price: Number(price),
    relativeStrength: Number(strength.toFixed(6)),
    pnlPct: pnlPct !== null ? Number(pnlPct.toFixed(3)) : null,
    distanceToTpPct:
      distanceToTpPct !== null
        ? Number(distanceToTpPct.toFixed(3))
        : null,
    distanceToSlPct:
      distanceToSlPct !== null
        ? Number(distanceToSlPct.toFixed(3))
        : null
  };
}

function createSignal(leader, detection) {
  const now = new Date().toISOString();
  const id = `${leader.symbol}_${leader.direction}_${Date.now()}`;

  return {
    id,
    symbol: leader.symbol,
    direction: leader.direction,
    status: 'ACTIVE',
    result: null,

    entryPrice: detection.entry,
    entryTime: now,
    stopLoss: detection.stopLoss,
    target: detection.target,
    rrRatio: detection.rrRatio,
    atr: detection.atr,

    detectedAt: now,
    closedAt: null,
    closePrice: null,
    rMultiple: null,

    peak: detection.peak,
    correction: detection.correction,
    returnPhase: detection.returnPhase,

    leaderScore: leader.score ?? null,
    leaderState: leader.state ?? null,
    leaderMatchQuality: leader.matchQuality ?? null,

    events: [
      {
        time: now,
        type: 'SIGNAL_CREATED',
        description:
          `Correction of ${(detection.correction.dropRatio * 100).toFixed(0)}% in relative strength, ` +
          `power returning with acceleration ${detection.returnPhase.acceleration.toFixed(4)}, ` +
          `volume ratio ${detection.returnPhase.volumeRatioLast.toFixed(2)}.`,
        price: detection.entry,
        target: detection.target,
        stopLoss: detection.stopLoss,
        rrRatio: detection.rrRatio
      }
    ]
  };
}

function isDuplicateAgainstHistory(signalCandidate, allSignals) {
  const symbol = signalCandidate.symbol;
  const direction = signalCandidate.direction;
  const minGapMs = MIN_HOURS_BETWEEN_SIGNALS * 60 * 60 * 1000;

  return allSignals.some(existing => {
    if (
      existing.symbol !== symbol ||
      existing.direction !== direction
    ) {
      return false;
    }

    if (existing.status === 'ACTIVE') return true;

    const closedAt = existing.closedAt
      ? new Date(existing.closedAt).getTime()
      : 0;

    if (!Number.isFinite(closedAt) || closedAt === 0) return false;

    return Date.now() - closedAt < minGapMs;
  });
}

function getDateKey(isoString) {
  if (!isoString) return null;
  const date = new Date(isoString);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function buildDailyReports(signals) {
  const map = new Map();

  for (const signal of signals) {
    if (!signal.closedAt) continue;
    const dateKey = getDateKey(signal.closedAt);
    if (!dateKey) continue;

    if (!map.has(dateKey)) {
      map.set(dateKey, {
        date: dateKey,
        closed: 0,
        wins: 0,
        losses: 0,
        invalidated: 0,
        expired: 0,
        totalR: 0
      });
    }

    const day = map.get(dateKey);
    day.closed++;

    if (signal.result === 'WIN') day.wins++;
    else if (signal.result === 'LOSS') day.losses++;
    else if (signal.result === 'INVALIDATED') day.invalidated++;
    else if (signal.result === 'EXPIRED') day.expired++;

    if (Number.isFinite(signal.rMultiple)) {
      day.totalR += signal.rMultiple;
    }
  }

  const cutoff = new Date();
  cutoff.setUTCDate(
    cutoff.getUTCDate() - DAILY_REPORT_RETENTION_DAYS
  );
  const cutoffKey = cutoff.toISOString().slice(0, 10);

  const sorted = [...map.values()]
    .filter(report => report.date >= cutoffKey)
    .sort((a, b) => a.date.localeCompare(b.date));

  return sorted.map(report => {
    const totalFinished = report.wins + report.losses;
    return {
      ...report,
      winRate:
        totalFinished > 0
          ? Number(
              ((report.wins / totalFinished) * 100).toFixed(2)
            )
          : 0,
      totalR: Number(report.totalR.toFixed(4))
    };
  });
}

function computeStats(signals) {
  let active = 0;
  let wins = 0;
  let losses = 0;
  let invalidated = 0;
  let expired = 0;
  let totalR = 0;

  for (const signal of signals) {
    if (signal.status === 'ACTIVE') active++;
    if (signal.result === 'WIN') wins++;
    if (signal.result === 'LOSS') losses++;
    if (signal.result === 'INVALIDATED') invalidated++;
    if (signal.result === 'EXPIRED') expired++;
    if (Number.isFinite(signal.rMultiple)) {
      totalR += signal.rMultiple;
    }
  }

  const finished = wins + losses;

  return {
    totalSignals: signals.length,
    activeSignals: active,
    closedSignals: wins + losses + invalidated + expired,
    wins,
    losses,
    invalidated,
    expired,
    winRate:
      finished > 0
        ? Number(((wins / finished) * 100).toFixed(2))
        : 0,
    totalR: Number(totalR.toFixed(4))
  };
}

async function fetchCandlesForSymbols(symbols) {
  const results = new Map();
  const list = [...symbols];

  for (
    let start = 0;
    start < list.length;
    start += ASSET_BATCH_SIZE
  ) {
    const batch = list.slice(start, start + ASSET_BATCH_SIZE);

    const batchResults = await Promise.all(
      batch.map(async symbol => {
        try {
          const candles = await fetch15mCandles(symbol);
          return [symbol, candles];
        } catch (error) {
          console.warn(
            `[15M] Failed candles for ${symbol}: ${error.message}`
          );
          return [symbol, []];
        }
      })
    );

    for (const [symbol, candles] of batchResults) {
      results.set(symbol, candles);
    }
  }

  return results;
}

function getUniqueLeaders(leadersData) {
  const longList = Array.isArray(leadersData?.longLeaders)
    ? leadersData.longLeaders
    : [];
  const shortList = Array.isArray(leadersData?.shortLeaders)
    ? leadersData.shortLeaders
    : [];

  const byKey = new Map();

  for (const leader of longList) {
    if (!leader?.symbol) continue;
    const key = `${leader.symbol}__LONG`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        symbol: leader.symbol,
        direction: 'LONG',
        score: safeNumber(leader.score),
        state: leader.state ?? null,
        matchQuality: leader.matchQuality ?? null
      });
    }
  }

  for (const leader of shortList) {
    if (!leader?.symbol) continue;
    const key = `${leader.symbol}__SHORT`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        symbol: leader.symbol,
        direction: 'SHORT',
        score: safeNumber(leader.score),
        state: leader.state ?? null,
        matchQuality: leader.matchQuality ?? null
      });
    }
  }

  return [...byKey.values()];
}

function buildCompactAlignedCandles(altCandles, btcCandles) {
  if (
    !Array.isArray(altCandles) ||
    altCandles.length === 0
  ) {
    return [];
  }

  const btcTimeMap = new Map();
  if (Array.isArray(btcCandles)) {
    btcCandles.forEach(candle => {
      btcTimeMap.set(candle.time, candle);
    });
  }

  const startIdx = Math.max(
    0,
    altCandles.length - CHARTS_CANDLE_LIMIT
  );

  const result = [];

  for (let i = startIdx; i < altCandles.length; i++) {
    const candle = altCandles[i];
    const prevCandle = i > 0 ? altCandles[i - 1] : null;
    const btcCandle = btcTimeMap.get(candle.time);
    const prevBtcCandle = prevCandle
      ? btcTimeMap.get(prevCandle.time)
      : null;

    let altRet = null;
    if (prevCandle && prevCandle.close > 0) {
      altRet =
        (candle.close - prevCandle.close) /
        prevCandle.close;
    }

    let btcRet = null;
    if (
      btcCandle &&
      prevBtcCandle &&
      prevBtcCandle.close > 0
    ) {
      btcRet =
        (btcCandle.close - prevBtcCandle.close) /
        prevBtcCandle.close;
    }

    const relRet =
      altRet !== null && btcRet !== null
        ? altRet - btcRet
        : null;

    result.push([
      candle.time,
      Number(candle.open.toFixed(8)),
      Number(candle.high.toFixed(8)),
      Number(candle.low.toFixed(8)),
      Number(candle.close.toFixed(8)),
      Number(candle.volume.toFixed(4)),
      altRet !== null
        ? Number(altRet.toFixed(8))
        : null,
      btcRet !== null
        ? Number(btcRet.toFixed(8))
        : null,
      relRet !== null
        ? Number(relRet.toFixed(8))
        : null
    ]);
  }

  return result;
}

function buildCompactBtcCandles(btcCandles) {
  if (!Array.isArray(btcCandles)) return [];
  return btcCandles
    .slice(-CHARTS_CANDLE_LIMIT)
    .map(candle => [
      candle.time,
      Number(candle.open.toFixed(8)),
      Number(candle.high.toFixed(8)),
      Number(candle.low.toFixed(8)),
      Number(candle.close.toFixed(8)),
      Number(candle.volume.toFixed(4))
    ]);
}

function buildChartsPayload(leaders, candleMap, btcCandles) {
  const charts = {};

  for (const leader of leaders) {
    const candles = candleMap.get(leader.symbol) || [];
    if (candles.length < 2) continue;

    charts[leader.symbol] = {
      direction: leader.direction,
      candles: buildCompactAlignedCandles(candles, btcCandles)
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    candleLimit: CHARTS_CANDLE_LIMIT,
    btc: buildCompactBtcCandles(btcCandles),
    leaders: charts
  };
}

async function main() {
  const startedAt = Date.now();

  console.log(
    '\n======================================================'
  );
  console.log('⚡ 15-Minute Signal Scanner');
  console.log(
    '======================================================'
  );

  if (!fs.existsSync(LEADERS_FILE)) {
    console.log(
      '[15M] Leaders file not found. Run the leader scanner first.'
    );
    return;
  }

  const leadersData = readJson(LEADERS_FILE);
  if (!leadersData) {
    console.log('[15M] Leaders file could not be parsed.');
    return;
  }

  const existing = readJson(OUTPUT_FILE) || {
    updatedAt: null,
    lastScanAt: null,
    signals: [],
    stats: null,
    dailyReports: []
  };

  const signals = Array.isArray(existing.signals)
    ? [...existing.signals]
    : [];

  const leaders = getUniqueLeaders(leadersData);

  console.log(
    `[15M] Leaders loaded: ${leaders.length} (LONG + SHORT).`
  );

  const activeSignals = signals.filter(
    signal => signal.status === 'ACTIVE'
  );

  const symbolSet = new Set();
  for (const leader of leaders) {
    symbolSet.add(leader.symbol);
  }
  for (const signal of activeSignals) {
    symbolSet.add(signal.symbol);
  }

  const btcCandles = await fetch15mCandles('BTC_USDT');

  if (
    !Array.isArray(btcCandles) ||
    btcCandles.length < MIN_CANDLES_FOR_PATTERN
  ) {
    console.log(
      '[15M] BTC candles insufficient. Skipping detection this scan.'
    );
  }

  console.log(
    `[15M] Fetching 15m candles for ${symbolSet.size} symbols...`
  );

  const candleMap = await fetchCandlesForSymbols(symbolSet);

  const btcAlignedEmpty =
    !Array.isArray(btcCandles) ||
    btcCandles.length < MIN_CANDLES_FOR_PATTERN;

  console.log(
    `[15M] Active signals at start: ${activeSignals.length}`
  );

  for (const signal of signals) {
    if (signal.status !== 'ACTIVE') continue;

    const candles = candleMap.get(signal.symbol) || [];

    const outcome = checkSignalAgainstCandles(signal, candles);
    if (outcome) {
      signal.status = outcome.status;
      signal.result = outcome.result;
      signal.closedAt = outcome.time;
      signal.closePrice = outcome.price;
      signal.rMultiple = getRMultiple(signal, outcome.price);

      appendEvent(signal, {
        time: outcome.time,
        type: outcome.status,
        description: outcome.reason,
        price: outcome.price,
        rMultiple: signal.rMultiple
      });
      continue;
    }

    const invalidation = checkInvalidation(
      signal,
      btcCandles,
      candles
    );
    if (invalidation) {
      signal.status = invalidation.status;
      signal.result = invalidation.result;
      signal.closedAt = invalidation.time;
      signal.closePrice = invalidation.price;
      signal.rMultiple = getRMultiple(signal, invalidation.price);

      appendEvent(signal, {
        time: invalidation.time,
        type: invalidation.status,
        description: invalidation.reason,
        price: invalidation.price,
        rMultiple: signal.rMultiple
      });
      continue;
    }

    const expiry = checkExpiry(signal);
    if (expiry) {
      signal.status = expiry.status;
      signal.result = expiry.result;
      signal.closedAt = expiry.time;
      signal.closePrice = expiry.price;
      signal.rMultiple = null;

      appendEvent(signal, {
        time: expiry.time,
        type: expiry.status,
        description: expiry.reason
      });
      continue;
    }

    const monitoring = buildMonitoringEvent(
      signal,
      candles,
      btcCandles
    );
    if (monitoring) {
      appendEvent(signal, monitoring);
    }
  }

  const newlyCreated = [];

  if (!btcAlignedEmpty) {
    const candidates = [];

    for (const leader of leaders) {
      if (isDuplicateAgainstHistory(leader, signals)) continue;

      const candles = candleMap.get(leader.symbol) || [];

      if (
        !Array.isArray(candles) ||
        candles.length < MIN_CANDLES_FOR_PATTERN
      ) {
        continue;
      }

      const series = buildAlignedSeries(candles, btcCandles);
      const detection = detectCorrectionAndReturn(
        series,
        leader.direction
      );

      if (detection.detected) {
        const score =
          detection.rrRatio * 20 +
          Math.abs(detection.returnPhase.acceleration) * 100 +
          detection.returnPhase.volumeRatioLast * 5 +
          safeNumber(leader.score) * 0.5;

        candidates.push({ leader, detection, score });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    const toCreate = candidates.slice(0, MAX_SIGNALS_PER_SCAN);

    for (const candidate of toCreate) {
      const signal = createSignal(
        candidate.leader,
        candidate.detection
      );
      signals.unshift(signal);
      newlyCreated.push(signal);
    }
  }

  const dailyReports = buildDailyReports(signals);
  const stats = computeStats(signals);

  const output = {
    updatedAt: new Date().toISOString(),
    lastScanAt: new Date().toISOString(),
    scanDurationMs: Date.now() - startedAt,
    signals,
    stats,
    dailyReports
  };

  atomicWriteJson(OUTPUT_FILE, output);

  const chartsPayload = buildChartsPayload(
    leaders,
    candleMap,
    btcCandles
  );

  atomicWriteCompactJson(CHARTS_FILE, chartsPayload);

  const chartsFileSize = fs.statSync(CHARTS_FILE).size;
  const chartsLeaderCount =
    Object.keys(chartsPayload.leaders).length;

  console.log(
    `[15M] New signals this scan: ${newlyCreated.length}`
  );

  for (const signal of newlyCreated) {
    console.log(
      `[15M] + ${signal.symbol} ${signal.direction} ` +
        `entry=${signal.entryPrice} ` +
        `SL=${signal.stopLoss} ` +
        `TP=${signal.target} ` +
        `RR=${signal.rrRatio.toFixed(2)}`
    );
  }

  const closedThisRun = signals.filter(signal => {
    return (
      signal.closedAt &&
      new Date(signal.closedAt).getTime() >= startedAt
    );
  });

  console.log(
    `[15M] Signals closed this run: ${closedThisRun.length}`
  );

  for (const signal of closedThisRun) {
    console.log(
      `[15M] - ${signal.symbol} ${signal.direction} ` +
        `${signal.status} ` +
        `R=${signal.rMultiple !== null
          ? signal.rMultiple.toFixed(2)
          : 'n/a'}`
    );
  }

  console.log(
    `[15M] Active after run: ${stats.activeSignals}`
  );
  console.log(
    `[15M] Total signals: ${stats.totalSignals}`
  );
  console.log(
    `[15M] Wins: ${stats.wins} | Losses: ${stats.losses} | ` +
      `Invalidated: ${stats.invalidated} | Expired: ${stats.expired}`
  );
  console.log(`[15M] Win rate: ${stats.winRate}%`);
  console.log(`[15M] Total R: ${stats.totalR}`);

  console.log(
    `[15M] Chart data saved: ${CHARTS_FILE}`
  );
  console.log(
    `[15M] Charts included: ${chartsLeaderCount} leaders, ${(
      chartsFileSize / 1024
    ).toFixed(0)} KB`
  );

  console.log(
    `[15M] Completion time: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
  );
  console.log(
    '======================================================\n'
  );
}

main().catch(error => {
  console.error('\n[15M] FATAL ERROR:', error);
  process.exit(1);
});
