/**
 * src/scripts/runEarlyLongScan.js
 *
 * Early LONG signal scanner. Logic version 2.0.
 *
 * Changes from 1.0:
 *   - CANDLE_LIMIT       : 96      -> 200     (space for analysis and signal checks)
 *   - EXPIRY_MS          : 24h     -> 6h      (short lifecycle matches 15m timeframe)
 *   - SL                 : structural low of last 8 candles - 0.4 ATR
 *   - SL capped between  : 0.3% and 2% of entry
 *   - TP                 : nearest high of last 16 candles or 2.5x risk
 *   - TP capped between  : 1% and 4% of entry
 *   - MAX_ACTIVE_SIGNALS : unlimited -> 15
 *   - Legacy ACTIVE signals (logicVersion !== '2.0') auto-expire on load
 *   - Detailed rejection breakdown logged at the end of every run
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  analyzeEarlyLongCandidates
} from '../analysis/earlyLongStrength.js';

const LOGIC_VERSION = '2.0';

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';

const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 1200;
const MAX_RETRY_DELAY_MS = 15000;

const CANDLE_CONCURRENCY = 4;
const CANDLE_DELAY_MS = 180;
const ASSET_BATCH_SIZE = 6;

const CANDLE_LIMIT = 200;

const SL_STRUCTURE_CANDLES = 8;
const TP_STRUCTURE_CANDLES = 16;
const ATR_PERIOD = 14;
const SL_ATR_BUFFER = 0.4;

const MIN_SL_PCT = 0.003;
const MAX_SL_PCT = 0.02;
const MIN_TP_PCT = 0.01;
const MAX_TP_PCT = 0.04;
const TP_RISK_MULTIPLIER = 2.5;

const EXPIRY_MS = 6 * 60 * 60 * 1000;
const COOLDOWN_MS = 60 * 60 * 1000;

const MAX_ACTIVE_SIGNALS = 15;
const MAX_CANDIDATES = 30;
const MAX_SIGNAL_HISTORY_DAYS = 90;

const STRONG_SCORE_THRESHOLD = 75;

const DATA_DIR = path.resolve('data');
const SIGNALS_FILE = path.join(DATA_DIR, 'early-long-signals.json');
const EXCLUDED_REPORT_FILE = path.join(DATA_DIR, 'early-long-excluded.json');

const EXCLUDED_PREFIXES = [
  'USDC_', 'FDUSD_', 'USDE_', 'TUSD_', 'DAI_',
  'FRAX_', 'USDP_', 'GUSD_', 'PYUSD_', 'BUSD_',
  'EUR_', 'EURI_', 'AEUR_', 'XUSD_', 'USD_'
];

const STABLE_SYMBOLS = new Set([
  'USDT', 'USDC', 'USDE', 'FDUSD', 'TUSD',
  'DAI', 'FRAX', 'USDP', 'GUSD', 'PYUSD',
  'BUSD', 'EUR', 'EURI', 'AEUR', 'XUSD', 'USD'
]);

const COMMODITY_SYMBOLS = new Set([
  'XAUT', 'PAXG', 'XAU', 'XAG', 'PAX',
  'GOLD', 'SILVER', 'OIL', 'WTI', 'BRENT', 'CL', 'NG'
]);

const INDEX_SYMBOLS = new Set([
  'SPX', 'NDX', 'DJI', 'VIX',
  'SPY', 'QQQ', 'DIA', 'IWM',
  'TQQQ', 'SQQQ', 'SOXL', 'SOXS',
  'SPXL', 'SPXS', 'QQQM', 'QQQS',
  'GLD', 'SLV', 'TLT', 'IEF', 'SHY',
  'HYG', 'LQD', 'ARKK', 'VXX',
  'USO', 'UNG', 'KWEB', 'EEM',
  'FXI', 'SMH', 'SOXX',
  'XLK', 'XLF', 'XLE', 'XLV',
  'XLP', 'XLY', 'XLI', 'XLB',
  'XLU', 'XLRE'
]);

const EQUITY_SYMBOLS = new Set([
  'KIOXIA', 'HYGON', 'MCHP', 'INTW',
  'AMD', 'NVDA', 'ARM', 'TSM', 'ASML',
  'MU', 'INTC', 'QCOM', 'AVGO', 'BRCM',
  'ACCELINK', 'SUNGROW', 'ZHIPU', 'ZHIPUHKD',
  'LENOVO', 'SINOCERA', 'YJTECH', 'SHITECH',
  'AMEC', 'SSTECH', 'OPENAI', 'KORU',
  'GEELY', 'NIO', 'XPEV', 'RIVN',
  'LCID', 'F', 'GM',
  'CIFR', 'MARA', 'RIOT', 'HUT',
  'BITF', 'CLSK',
  'HIMS', 'PFE', 'JNJ',
  'JPM', 'GS', 'MS', 'BAC',
  'WFC', 'C', 'AXP',
  'AAPL', 'TSLA', 'MSFT', 'AMZN',
  'META', 'GOOGL', 'GOOG',
  'NFLX', 'HOOD', 'COIN', 'MSTR',
  'PLTR', 'IREN', 'AXTI', 'AAOI',
  'DELL', 'ORCL', 'UBER',
  'LYFT', 'DIS', 'SBUX', 'WMT',
  'BA', 'GE', 'PYPL', 'SQ'
]);

const LEVERAGED_PATTERNS = [
  /(?:^|_)\d+L(?:_|$)/i,
  /(?:^|_)\d+S(?:_|$)/i,
  /(?:^|_)LONG(?:_|$)/i,
  /(?:^|_)SHORT(?:_|$)/i,
  /UP_USDT$/i,
  /DOWN_USDT$/i,
  /BULL_USDT$/i,
  /BEAR_USDT$/i
];

const EQUITY_SUFFIX_PATTERNS = [
  /HKD$/i
];

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function atomicWriteJson(filePath, value) {
  ensureDir(filePath);
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), 'utf8');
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
  const retryAfter = response?.headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
    const dateValue = Date.parse(retryAfter);
    if (Number.isFinite(dateValue)) {
      const delay = dateValue - Date.now();
      if (delay > 0) return Math.min(delay, MAX_RETRY_DELAY_MS);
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
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': `EarlyLongScanner/${LOGIC_VERSION}`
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

        if (!retryable || attempt >= retries) throw error;

        const delay = getRetryAfterMs(response, attempt);
        console.warn(
          `[SIGNAL] ${response.status}; retry ${attempt}/${retries - 1} in ${delay}ms`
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

      if (!retryable || attempt >= retries) throw error;

      const delay = Math.min(
        BASE_RETRY_DELAY_MS * 2 ** (attempt - 1),
        MAX_RETRY_DELAY_MS
      );
      console.warn(
        `[SIGNAL] ${error.message}; retry ${attempt}/${retries - 1} in ${delay}ms`
      );
      await sleep(delay);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError ?? new Error(`Gate API request failed: ${endpoint}`);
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
    .filter(c => c.time > 0 && c.close > 0)
    .sort((a, b) => a.time - b.time);
}

function computeATR(candles, period = ATR_PERIOD) {
  if (!Array.isArray(candles) || candles.length < period + 1) return 0;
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
  return recent.reduce((s, v) => s + v, 0) / recent.length;
}

function getBaseSymbol(contract) {
  return String(contract ?? '').replace(/_USDT$/i, '').toUpperCase();
}

function hasNonLatin(value) {
  return /[^\x00-\x7F]/u.test(String(value ?? ''));
}

function isExcludedAsset(contract) {
  const upper = String(contract ?? '').toUpperCase();
  const base = getBaseSymbol(contract);

  if (hasNonLatin(upper)) {
    return { excluded: true, reason: 'non_latin_symbol_name' };
  }

  for (const prefix of EXCLUDED_PREFIXES) {
    if (upper.startsWith(prefix)) {
      return { excluded: true, reason: 'stable_or_fiat_prefix' };
    }
  }

  if (STABLE_SYMBOLS.has(upper) || STABLE_SYMBOLS.has(base)) {
    return { excluded: true, reason: 'stablecoin_or_fiat' };
  }

  if (
    COMMODITY_SYMBOLS.has(base) ||
    INDEX_SYMBOLS.has(base) ||
    EQUITY_SYMBOLS.has(base)
  ) {
    return { excluded: true, reason: 'non_crypto_asset' };
  }

  for (const pattern of LEVERAGED_PATTERNS) {
    if (pattern.test(upper)) {
      return { excluded: true, reason: 'leveraged_product' };
    }
  }

  for (const pattern of EQUITY_SUFFIX_PATTERNS) {
    if (pattern.test(base)) {
      return { excluded: true, reason: 'equity_suffix' };
    }
  }

  return { excluded: false, reason: null };
}

async function fetchUniverse() {
  console.log('[SIGNAL] Fetching Gate USDT futures universe...');

  const [tickers, contracts] = await Promise.all([
    gateFetch('/futures/usdt/tickers'),
    gateFetch('/futures/usdt/contracts')
  ]);

  if (!Array.isArray(tickers)) {
    throw new Error('Gate tickers response is invalid.');
  }

  const contractMap = new Map(
    Array.isArray(contracts) ? contracts.map(c => [c.name, c]) : []
  );

  const eligible = [];
  const excluded = [];
  const reasonCounts = {};

  for (const ticker of tickers) {
    const contract = ticker.contract ?? '';
    if (!contract.endsWith('_USDT')) continue;
    if (contract === 'BTC_USDT') continue;

    const info = contractMap.get(contract);
    if (info?.in_delisting) {
      excluded.push({ symbol: contract, reason: 'in_delisting' });
      reasonCounts['in_delisting'] = (reasonCounts['in_delisting'] ?? 0) + 1;
      continue;
    }

    const ex = isExcludedAsset(contract);
    if (ex.excluded) {
      excluded.push({ symbol: contract, reason: ex.reason });
      reasonCounts[ex.reason] = (reasonCounts[ex.reason] ?? 0) + 1;
      continue;
    }

    const volumeQuote = safeNumber(
      ticker.volume_24h_quote ?? ticker.volume_24h_settle ?? 0
    );

    if (volumeQuote <= 0) {
      excluded.push({ symbol: contract, reason: 'missing_quote_volume' });
      reasonCounts['missing_quote_volume'] =
        (reasonCounts['missing_quote_volume'] ?? 0) + 1;
      continue;
    }

    eligible.push({
      symbol: contract,
      baseSymbol: getBaseSymbol(contract),
      lastPrice: safeNumber(ticker.last),
      volume24hQuote: volumeQuote
    });
  }

  eligible.sort((a, b) => b.volume24hQuote - a.volume24hQuote);

  console.log(
    `[SIGNAL] Universe: ${eligible.length} eligible | ${excluded.length} excluded.`
  );

  if (Object.keys(reasonCounts).length) {
    console.log(
      `[SIGNAL] Exclusion reasons: ${Object.entries(reasonCounts)
        .map(([r, c]) => `${r}: ${c}`)
        .join(' | ')}`
    );
  }

  return { eligible, excluded, reasonCounts };
}

let activeRequests = 0;
const pendingResolvers = [];

async function acquireSlot() {
  if (activeRequests < CANDLE_CONCURRENCY) {
    activeRequests++;
    return;
  }
  await new Promise(resolve => pendingResolvers.push(resolve));
  activeRequests++;
}

function releaseSlot() {
  activeRequests = Math.max(0, activeRequests - 1);
  const next = pendingResolvers.shift();
  if (next) next();
}

async function fetch15mCandles(symbol) {
  await acquireSlot();
  try {
    const raw = await gateFetch('/futures/usdt/candlesticks', {
      contract: symbol,
      interval: '15m',
      limit: CANDLE_LIMIT
    });
    return normalizeCandles(raw);
  } catch (error) {
    console.warn(`[SIGNAL] Candle fetch failed: ${symbol} - ${error.message}`);
    return [];
  } finally {
    await sleep(CANDLE_DELAY_MS);
    releaseSlot();
  }
}

async function fetchAllCandles(symbols) {
  const map = new Map();
  const list = [...symbols];
  const total = list.length;

  for (let i = 0; i < total; i += ASSET_BATCH_SIZE) {
    const batch = list.slice(i, i + ASSET_BATCH_SIZE);

    const results = await Promise.all(
      batch.map(async symbol => {
        const candles = await fetch15mCandles(symbol);
        return [symbol, candles];
      })
    );

    for (const [symbol, candles] of results) {
      map.set(symbol, candles);
    }

    const processed = Math.min(i + ASSET_BATCH_SIZE, total);
    if (processed % 60 === 0 || processed === total) {
      console.log(`[SIGNAL] Progress: ${processed}/${total} symbols`);
    }
  }

  return map;
}

// ─── Structural SL/TP with percent caps ───────────────────
function calculateStructuralSLTP(candles) {
  if (!Array.isArray(candles) || candles.length < TP_STRUCTURE_CANDLES + 2) {
    return { rejected: true, reason: 'insufficient_candles' };
  }

  const closed = candles.slice(0, -1);
  if (closed.length < TP_STRUCTURE_CANDLES + 1) {
    return { rejected: true, reason: 'insufficient_closed_candles' };
  }

  const entry = candles[candles.length - 1].close;
  if (!Number.isFinite(entry) || entry <= 0) {
    return { rejected: true, reason: 'invalid_entry' };
  }

  const atr = computeATR(closed);
  if (atr <= 0) {
    return { rejected: true, reason: 'invalid_atr' };
  }

  // SL from last 8 candles
  const slLookback = closed.slice(-SL_STRUCTURE_CANDLES);
  const slBase = Math.min(...slLookback.map(c => c.low));
  let sl = slBase - atr * SL_ATR_BUFFER;

  // SL percent caps
  const slDistance = entry - sl;
  const slPct = slDistance / entry;
  if (slPct < MIN_SL_PCT) {
    sl = entry * (1 - MIN_SL_PCT);
  } else if (slPct > MAX_SL_PCT) {
    sl = entry * (1 - MAX_SL_PCT);
  }

  if (sl >= entry) {
    return { rejected: true, reason: 'sl_above_entry' };
  }

  // TP from last 16 candles or risk multiple
  const tpLookback = closed.slice(-TP_STRUCTURE_CANDLES);
  const highsAboveEntry = tpLookback
    .map(c => c.high)
    .filter(h => h > entry)
    .sort((a, b) => a - b);

  const finalRisk = entry - sl;
  const riskTarget = entry + finalRisk * TP_RISK_MULTIPLIER;

  let tp;
  if (highsAboveEntry.length > 0) {
    // Prefer the first structural high above entry
    // but not before riskTarget is at least 1.5x
    const structuralTarget = highsAboveEntry[0];
    tp = Math.min(structuralTarget, riskTarget);
    if (tp < entry + finalRisk * 1.5) {
      tp = Math.min(riskTarget, structuralTarget * 1.02);
    }
  } else {
    tp = riskTarget;
  }

  // TP percent caps
  const tpDistance = tp - entry;
  const tpPct = tpDistance / entry;
  if (tpPct < MIN_TP_PCT) {
    tp = entry * (1 + MIN_TP_PCT);
  } else if (tpPct > MAX_TP_PCT) {
    tp = entry * (1 + MAX_TP_PCT);
  }

  if (tp <= entry) {
    return { rejected: true, reason: 'tp_below_entry' };
  }

  return {
    rejected: false,
    entry,
    sl,
    tp,
    atr,
    slPct: (entry - sl) / entry,
    tpPct: (tp - entry) / entry,
    structural: {
      slBase,
      slLookbackCount: slLookback.length,
      tpLookbackCount: tpLookback.length
    }
  };
}

// ─── Signal construction ─────────────────────────────────
function computeIsStrong(candidate) {
  if (candidate?.state === 'STARTING') return true;
  if ((Number(candidate?.score) || 0) >= STRONG_SCORE_THRESHOLD) return true;
  return false;
}

function buildSignalFromCandidate(candidate, candles) {
  const result = calculateStructuralSLTP(candles);

  if (result.rejected) {
    return { rejected: true, reason: result.reason };
  }

  const now = new Date().toISOString();
  const isStrong = computeIsStrong(candidate);

  return {
    rejected: false,
    signal: {
      id: `${candidate.symbol}_LONG_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      logicVersion: LOGIC_VERSION,
      symbol: candidate.symbol,
      direction: 'LONG',
      status: 'ACTIVE',
      result: null,
      isStrong,

      entry: Number(result.entry.toFixed(8)),
      sl: Number(result.sl.toFixed(8)),
      tp: Number(result.tp.toFixed(8)),
      atr: Number(result.atr.toFixed(8)),
      slPct: Number((result.slPct * 100).toFixed(3)),
      tpPct: Number((result.tpPct * 100).toFixed(3)),

      detectedAt: now,
      closedAt: null,
      closePrice: null,
      rMultiple: null,

      score: candidate.score,
      state: candidate.state,
      roomPct: candidate.roomPct,
      volumeRatio: candidate.volumeRatio3vs20,
      pricePositionPct: candidate.pricePositionPct,
      fresh8Pct: candidate.fresh8CandlesPct,

      structural: {
        slBase: Number(result.structural.slBase.toFixed(8)),
        slLookbackCount: result.structural.slLookbackCount,
        tpLookbackCount: result.structural.tpLookbackCount
      },

      candles: candidate.candles
    }
  };
}

function calculateR(signal, exitPrice) {
  const entry = safeNumber(signal.entry);
  const sl = safeNumber(signal.sl);
  const exit = safeNumber(exitPrice);
  if (!entry || !sl || !exit) return null;
  const initialRisk = entry - sl;
  if (initialRisk <= 0) return null;
  return Number(((exit - entry) / initialRisk).toFixed(4));
}

function checkSignalOutcome(signal, candles) {
  const detectedAt = new Date(signal.detectedAt).getTime();
  if (!Number.isFinite(detectedAt)) return null;

  if (!Array.isArray(candles) || candles.length === 0) {
    if (Date.now() - detectedAt >= EXPIRY_MS) {
      return {
        status: 'EXPIRED',
        result: 'EXPIRED',
        closePrice: null,
        closedAt: new Date().toISOString(),
        reason: 'Expired without candle data.'
      };
    }
    return null;
  }

  const newer = candles.filter(c => c.time > detectedAt);

  for (const candle of newer) {
    const tpHit = candle.high >= signal.tp;
    const slHit = candle.low <= signal.sl;

    if (tpHit && slHit) {
      return {
        status: 'LOSS',
        result: 'LOSS',
        closePrice: signal.sl,
        closedAt: new Date(candle.time).toISOString(),
        reason: 'Both TP and SL in same candle; conservative LOSS.'
      };
    }

    if (tpHit) {
      return {
        status: 'WIN',
        result: 'WIN',
        closePrice: signal.tp,
        closedAt: new Date(candle.time).toISOString(),
        reason: 'Reached structural TP.'
      };
    }

    if (slHit) {
      return {
        status: 'LOSS',
        result: 'LOSS',
        closePrice: signal.sl,
        closedAt: new Date(candle.time).toISOString(),
        reason: 'Hit structural SL.'
      };
    }
  }

  if (Date.now() - detectedAt >= EXPIRY_MS) {
    const last = newer.length > 0 ? newer[newer.length - 1] : null;
    return {
      status: 'EXPIRED',
      result: 'EXPIRED',
      closePrice: last ? Number(last.close.toFixed(8)) : null,
      closedAt: new Date().toISOString(),
      reason: `Expired after ${EXPIRY_MS / 3600000}h without TP or SL.`
    };
  }

  return null;
}

function applyOutcome(signal, outcome) {
  signal.status = outcome.status;
  signal.result = outcome.result;
  signal.closedAt = outcome.closedAt;
  signal.closePrice = outcome.closePrice;
  signal.rMultiple = calculateR(signal, outcome.closePrice);
  signal.outcomeReason = outcome.reason;
}

// ─── Legacy cleanup ──────────────────────────────────────
function cleanupLegacySignals(signals) {
  let cleaned = 0;
  for (const signal of signals) {
    if (signal.status !== 'ACTIVE') continue;
    if (signal.logicVersion === LOGIC_VERSION) continue;

    signal.status = 'DISCARDED';
    signal.result = 'DISCARDED';
    signal.closedAt = new Date().toISOString();
    signal.outcomeReason = `Legacy signal (logicVersion=${signal.logicVersion ?? 'unknown'}). Discarded under logic 2.0.`;
    cleaned++;
  }
  return cleaned;
}

// ─── Blocked symbols ─────────────────────────────────────
function buildActiveSymbolSet(signals) {
  const set = new Set();
  for (const s of signals) {
    if (s.status === 'ACTIVE') set.add(s.symbol);
  }
  return set;
}

function buildCooldownSymbolSet(signals) {
  const now = Date.now();
  const set = new Set();
  for (const s of signals) {
    if (s.status === 'ACTIVE') continue;
    if (!s.closedAt) continue;
    const t = new Date(s.closedAt).getTime();
    if (!Number.isFinite(t)) continue;
    if (now - t < COOLDOWN_MS) set.add(s.symbol);
  }
  return set;
}

// ─── Active cap management ───────────────────────────────
function enforceActiveCap(signals, newSignal) {
  const actives = signals.filter(s => s.status === 'ACTIVE');

  if (actives.length < MAX_ACTIVE_SIGNALS) {
    return { accepted: true, discarded: null };
  }

  const weakest = actives.reduce((w, s) => {
    if (!w) return s;
    if (Number(s.score) < Number(w.score)) return s;
    return w;
  }, null);

  if (!weakest) {
    return { accepted: true, discarded: null };
  }

  if (Number(newSignal.score) > Number(weakest.score)) {
    weakest.status = 'DISCARDED';
    weakest.result = 'DISCARDED';
    weakest.closedAt = new Date().toISOString();
    weakest.outcomeReason = `Replaced by higher-score signal ${newSignal.symbol} (score ${newSignal.score} vs ${weakest.score}).`;
    return { accepted: true, discarded: weakest };
  }

  return { accepted: false, discarded: null };
}

// ─── Reports and stats ──────────────────────────────────
function getDateKey(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function classifyAggregates(list) {
  const agg = { detected: 0, wins: 0, losses: 0, expired: 0, active: 0 };
  for (const s of list) {
    agg.detected++;
    if (s.status === 'WIN') agg.wins++;
    else if (s.status === 'LOSS') agg.losses++;
    else if (s.status === 'EXPIRED') agg.expired++;
    else if (s.status === 'ACTIVE') agg.active++;
  }
  const finished = agg.wins + agg.losses;
  return {
    ...agg,
    finished,
    winRate: finished > 0
      ? Number(((agg.wins / finished) * 100).toFixed(2))
      : null
  };
}

function buildDailyReports(signals) {
  const map = new Map();
  for (const signal of signals) {
    const dateKey = getDateKey(signal.detectedAt);
    if (!dateKey) continue;
    if (!map.has(dateKey)) {
      map.set(dateKey, { date: dateKey, all: [], strong: [], normal: [] });
    }
    const bucket = map.get(dateKey);
    bucket.all.push(signal);
    if (signal.isStrong) bucket.strong.push(signal);
    else bucket.normal.push(signal);
  }

  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - MAX_SIGNAL_HISTORY_DAYS);
  const cutoffKey = cutoff.toISOString().slice(0, 10);

  return [...map.values()]
    .filter(b => b.date >= cutoffKey)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(b => ({
      date: b.date,
      all: classifyAggregates(b.all),
      strong: classifyAggregates(b.strong),
      normal: classifyAggregates(b.normal)
    }));
}

function computeStats(signals) {
  const all = classifyAggregates(signals);
  const strong = classifyAggregates(signals.filter(s => s.isStrong));
  const normal = classifyAggregates(signals.filter(s => !s.isStrong));

  let totalR = 0;
  for (const s of signals) {
    if (Number.isFinite(s.rMultiple)) totalR += s.rMultiple;
  }

  return {
    all,
    strong,
    normal,
    totalR: Number(totalR.toFixed(4))
  };
}

// ─── Main ──────────────────────────────────────────────────
async function main() {
  const startedAt = Date.now();

  console.log('\n======================================================');
  console.log(`🌱 Early-Long Signal Scanner (logic ${LOGIC_VERSION})`);
  console.log('======================================================');

  const previous = readJson(SIGNALS_FILE) || { signals: [], dailyReports: [], stats: null };

  const signals = Array.isArray(previous.signals) ? [...previous.signals] : [];

  console.log(`[SIGNAL] Loaded ${signals.length} signals from previous state.`);

  // Legacy cleanup
  const legacyCleaned = cleanupLegacySignals(signals);
  if (legacyCleaned > 0) {
    console.log(`[SIGNAL] Discarded ${legacyCleaned} legacy ACTIVE signal(s) from older logic versions.`);
  }

  const activeAtStart = signals.filter(s => s.status === 'ACTIVE');
  console.log(`[SIGNAL] Active signals at start: ${activeAtStart.length}/${MAX_ACTIVE_SIGNALS}`);

  const universe = await fetchUniverse();
  if (universe.eligible.length < 5) {
    throw new Error(`Only ${universe.eligible.length} eligible assets found.`);
  }

  atomicWriteJson(EXCLUDED_REPORT_FILE, {
    generatedAt: new Date().toISOString(),
    total: universe.excluded.length,
    reasonCounts: universe.reasonCounts,
    excluded: universe.excluded
  });

  console.log('[SIGNAL] Fetching BTC 15m candles...');
  const btcCandles = await fetch15mCandles('BTC_USDT');

  if (!Array.isArray(btcCandles) || btcCandles.length < 96) {
    throw new Error(`Insufficient BTC 15m candles: got ${btcCandles.length}.`);
  }

  console.log(`[SIGNAL] BTC candles: ${btcCandles.length}`);

  const activeSymbolsAtStart = buildActiveSymbolSet(signals);
  const symbolsToFetch = new Set([
    ...universe.eligible.map(a => a.symbol),
    ...activeSymbolsAtStart
  ]);

  console.log(`[SIGNAL] Fetching 15m candles for ${symbolsToFetch.size} symbols...`);

  const candleMap = await fetchAllCandles(symbolsToFetch);
  console.log(`[SIGNAL] Candles received for ${candleMap.size} symbols.`);

  console.log('[SIGNAL] Checking active signals for outcomes...');
  const justClosed = [];

  for (const signal of signals) {
    if (signal.status !== 'ACTIVE') continue;
    const candles = candleMap.get(signal.symbol) || [];
    const outcome = checkSignalOutcome(signal, candles);

    if (outcome) {
      applyOutcome(signal, outcome);
      justClosed.push(signal);
    }
  }

  if (justClosed.length) {
    console.log(`[SIGNAL] ${justClosed.length} signal(s) closed this run:`);
    for (const s of justClosed) {
      console.log(
        `[SIGNAL]   ${s.symbol} ${s.status} ` +
        `${s.isStrong ? '(STRONG)' : '(normal)'} ` +
        `R=${s.rMultiple !== null ? s.rMultiple.toFixed(2) : 'n/a'}`
      );
    }
  } else {
    console.log('[SIGNAL] No active signals closed this run.');
  }

  // Analyze new candidates
  const activeSymbols = buildActiveSymbolSet(signals);
  const cooldownSymbols = buildCooldownSymbolSet(signals);
  const blocked = new Set([...activeSymbols, ...cooldownSymbols]);

  const assignableAssets = universe.eligible
    .filter(a => !blocked.has(a.symbol))
    .map(a => ({ symbol: a.symbol, candles: candleMap.get(a.symbol) || [] }))
    .filter(a => a.candles.length > 0);

  console.log(`[SIGNAL] Analyzing ${assignableAssets.length} assets for new candidates.`);

  const result = analyzeEarlyLongCandidates(assignableAssets, btcCandles, MAX_CANDIDATES);

  console.log(`[SIGNAL] Qualified candidates: ${result.candidates.length}`);

  if (result.rejectionBreakdown) {
    const entries = Object.entries(result.rejectionBreakdown)
      .sort((a, b) => b[1] - a[1]);
    console.log('[SIGNAL] Rejection breakdown:');
    for (const [reason, count] of entries) {
      console.log(`[SIGNAL]   - ${reason}: ${count}`);
    }
  }

  // Build new signals
  const newSignals = [];
  const sltpRejections = {};

  for (const candidate of result.candidates) {
    const candles = candleMap.get(candidate.symbol) || [];
    const built = buildSignalFromCandidate(candidate, candles);

    if (built.rejected) {
      sltpRejections[built.reason] = (sltpRejections[built.reason] || 0) + 1;
      continue;
    }

    const cap = enforceActiveCap(signals, built.signal);

    if (!cap.accepted) {
      sltpRejections['active_cap_rejected'] = (sltpRejections['active_cap_rejected'] || 0) + 1;
      continue;
    }

    if (cap.discarded) {
      console.log(
        `[SIGNAL]   Discarded weaker active ${cap.discarded.symbol} (score ${cap.discarded.score}) in favor of ${built.signal.symbol} (score ${built.signal.score}).`
      );
    }

    signals.unshift(built.signal);
    newSignals.push(built.signal);
  }

  if (Object.keys(sltpRejections).length) {
    console.log('[SIGNAL] SL/TP/cap rejections:');
    for (const [reason, count] of Object.entries(sltpRejections)) {
      console.log(`[SIGNAL]   - ${reason}: ${count}`);
    }
  }

  if (newSignals.length) {
    console.log(`[SIGNAL] ${newSignals.length} new signal(s) created:`);
    for (const s of newSignals) {
      console.log(
        `[SIGNAL]   + ${s.symbol} [${s.state}]${s.isStrong ? ' ⭐STRONG' : ''} ` +
        `entry=${s.entry} SL=${s.sl} (${s.slPct}%) TP=${s.tp} (${s.tpPct}%) score=${s.score}`
      );
    }
  } else {
    console.log('[SIGNAL] No new signals this run.');
  }

  // Trim old signals
  const cutoff = Date.now() - MAX_SIGNAL_HISTORY_DAYS * 24 * 60 * 60 * 1000;
  const trimmedSignals = signals.filter(s => {
    if (s.status === 'ACTIVE') return true;
    if (!s.closedAt) return false;
    const t = new Date(s.closedAt).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });

  if (trimmedSignals.length !== signals.length) {
    console.log(`[SIGNAL] Trimmed ${signals.length - trimmedSignals.length} signals older than ${MAX_SIGNAL_HISTORY_DAYS} days.`);
  }

  const finalSignals = trimmedSignals;
  const dailyReports = buildDailyReports(finalSignals);
  const stats = computeStats(finalSignals);

  const output = {
    generatedAt: new Date().toISOString(),
    logicVersion: LOGIC_VERSION,
    timeframe: '15m',
    direction: 'LONG_ONLY',
    signals: finalSignals,
    dailyReports,
    stats,
    summary: {
      analyzed: result.summary?.analyzed ?? assignableAssets.length,
      eligibleAssets: universe.eligible.length,
      excludedAssets: universe.excluded.length,
      qualifiedCandidates: result.candidates.length,
      newSignals: newSignals.length,
      closedThisRun: justClosed.length,
      legacyCleaned,
      activeSignals: stats.all.active,
      strongActive: stats.strong.active,
      maxActiveAllowed: MAX_ACTIVE_SIGNALS,
      totalSignals: stats.all.detected,
      btcCandleCount: btcCandles.length,
      rejectionBreakdown: result.rejectionBreakdown || {},
      sltpRejections,
      executionDurationMs: Date.now() - startedAt
    }
  };

  atomicWriteJson(SIGNALS_FILE, output);

  console.log('\n[SIGNAL] Stats (all):');
  console.log(`[SIGNAL]   Detected: ${stats.all.detected}`);
  console.log(`[SIGNAL]   Active: ${stats.all.active}/${MAX_ACTIVE_SIGNALS}`);
  console.log(`[SIGNAL]   Wins: ${stats.all.wins}`);
  console.log(`[SIGNAL]   Losses: ${stats.all.losses}`);
  console.log(`[SIGNAL]   Expired: ${stats.all.expired}`);
  console.log(`[SIGNAL]   Win rate: ${stats.all.winRate ?? '—'}%`);

  console.log('\n[SIGNAL] Stats (strong):');
  console.log(`[SIGNAL]   Detected: ${stats.strong.detected}`);
  console.log(`[SIGNAL]   Active: ${stats.strong.active}`);
  console.log(`[SIGNAL]   Wins: ${stats.strong.wins}`);
  console.log(`[SIGNAL]   Losses: ${stats.strong.losses}`);
  console.log(`[SIGNAL]   Win rate: ${stats.strong.winRate ?? '—'}%`);

  console.log('\n[SIGNAL] Stats (normal):');
  console.log(`[SIGNAL]   Detected: ${stats.normal.detected}`);
  console.log(`[SIGNAL]   Active: ${stats.normal.active}`);
  console.log(`[SIGNAL]   Wins: ${stats.normal.wins}`);
  console.log(`[SIGNAL]   Losses: ${stats.normal.losses}`);
  console.log(`[SIGNAL]   Win rate: ${stats.normal.winRate ?? '—'}%`);

  console.log(`[SIGNAL]   Total R (all): ${stats.totalR}`);

  if (dailyReports.length) {
    console.log('[SIGNAL] Recent daily reports (top 5):');
    for (const r of dailyReports.slice(0, 5)) {
      console.log(
        `[SIGNAL]   ${r.date} | ` +
        `all: ${r.all.wins}W/${r.all.losses}L/${r.all.active}A (${r.all.winRate ?? '—'}%) | ` +
        `strong: ${r.strong.wins}W/${r.strong.losses}L (${r.strong.winRate ?? '—'}%) | ` +
        `normal: ${r.normal.wins}W/${r.normal.losses}L (${r.normal.winRate ?? '—'}%)`
      );
    }
  }

  console.log(`\n[SIGNAL] Output saved to ${SIGNALS_FILE}`);
  console.log(`[SIGNAL] Completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  console.log('======================================================\n');
}

main().catch(error => {
  console.error('\n[SIGNAL] FATAL ERROR:', error);
  process.exit(1);
});
