/**
 * src/scripts/runEarlyLongScan.js
 *
 * Fetches the eligible Gate USDT universe, analyzes every asset
 * against BTC on 15m candles only, and writes the assets that are
 * at the beginning of an upward relative-strength move.
 *
 * Only LONG direction.
 * Only 15m timeframe.
 *
 * Output files:
 *   data/early-long-candidates.json   (candidates + summary)
 *   data/early-long-excluded.json     (exclusion report)
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  analyzeEarlyLongCandidates
} from '../analysis/earlyLongStrength.js';

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';

const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 1200;
const MAX_RETRY_DELAY_MS = 15000;

const CANDLE_CONCURRENCY = 4;
const CANDLE_DELAY_MS = 180;
const ASSET_BATCH_SIZE = 6;

const CANDLE_LIMIT = 96;

const MAX_CANDIDATES = 30;

const DATA_DIR = path.resolve('data');
const OUTPUT_FILE = path.join(
  DATA_DIR,
  'early-long-candidates.json'
);
const EXCLUDED_REPORT_FILE = path.join(
  DATA_DIR,
  'early-long-excluded.json'
);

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
          'User-Agent': 'EarlyLongScanner/1.0'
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
          `[EARLY-LONG] ${response.status}; retry ${attempt}/${retries - 1} in ${delay}ms`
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
        `[EARLY-LONG] ${error.message}; retry ${attempt}/${retries - 1} in ${delay}ms`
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
    .filter(c => c.time > 0 && c.close > 0)
    .sort((a, b) => a.time - b.time);
}

function getBaseSymbol(contract) {
  return String(contract ?? '')
    .replace(/_USDT$/i, '')
    .toUpperCase();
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
  console.log('[EARLY-LONG] Fetching Gate USDT futures universe...');

  const [tickers, contracts] = await Promise.all([
    gateFetch('/futures/usdt/tickers'),
    gateFetch('/futures/usdt/contracts')
  ]);

  if (!Array.isArray(tickers)) {
    throw new Error('Gate tickers response is invalid.');
  }

  const contractMap = new Map(
    Array.isArray(contracts)
      ? contracts.map(c => [c.name, c])
      : []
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
    `[EARLY-LONG] Universe: ${eligible.length} eligible | ${excluded.length} excluded.`
  );

  if (Object.keys(reasonCounts).length) {
    console.log(
      `[EARLY-LONG] Exclusion reasons: ${Object.entries(reasonCounts)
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
    console.warn(`[EARLY-LONG] Candle fetch failed: ${symbol} - ${error.message}`);
    return [];
  } finally {
    await sleep(CANDLE_DELAY_MS);
    releaseSlot();
  }
}

async function fetchAllAssetCandles(eligible) {
  const assets = [];
  const total = eligible.length;

  for (let i = 0; i < total; i += ASSET_BATCH_SIZE) {
    const batch = eligible.slice(i, i + ASSET_BATCH_SIZE);

    const results = await Promise.all(
      batch.map(async asset => {
        try {
          const candles = await fetch15mCandles(asset.symbol);
          return { symbol: asset.symbol, candles };
        } catch (error) {
          console.warn(`[EARLY-LONG] Skipping ${asset.symbol}: ${error.message}`);
          return null;
        }
      })
    );

    for (const r of results) {
      if (r && Array.isArray(r.candles) && r.candles.length > 0) {
        assets.push(r);
      }
    }

    const processed = Math.min(i + ASSET_BATCH_SIZE, total);
    if (processed % 60 === 0 || processed === total) {
      console.log(`[EARLY-LONG] Progress: ${processed}/${total} assets`);
    }
  }

  return assets;
}

async function main() {
  const startedAt = Date.now();

  console.log('\n======================================================');
  console.log('🌱 Early-Long Scanner (15m only, LONG only)');
  console.log('======================================================');

  const universe = await fetchUniverse();

  if (universe.eligible.length < 5) {
    throw new Error(
      `Only ${universe.eligible.length} eligible assets found.`
    );
  }

  atomicWriteJson(EXCLUDED_REPORT_FILE, {
    generatedAt: new Date().toISOString(),
    total: universe.excluded.length,
    reasonCounts: universe.reasonCounts,
    excluded: universe.excluded
  });

  console.log(
    `[EARLY-LONG] Exclusion report saved to ${EXCLUDED_REPORT_FILE}`
  );

  console.log('[EARLY-LONG] Fetching BTC 15m candles...');
  const btcCandles = await fetch15mCandles('BTC_USDT');

  if (!Array.isArray(btcCandles) || btcCandles.length < 96) {
    throw new Error(
      `Insufficient BTC 15m candles: got ${btcCandles.length}.`
    );
  }

  console.log(
    `[EARLY-LONG] BTC candles: ${btcCandles.length}`
  );

  console.log(
    `[EARLY-LONG] Fetching 15m candles for ${universe.eligible.length} assets...`
  );

  const assets = await fetchAllAssetCandles(universe.eligible);

  console.log(
    `[EARLY-LONG] Analyzing ${assets.length} assets against BTC...`
  );

  const result = analyzeEarlyLongCandidates(
    assets,
    btcCandles,
    MAX_CANDIDATES
  );

  result.summary = {
    ...result.summary,
    eligibleAssets: universe.eligible.length,
    excludedAssets: universe.excluded.length,
    fetchedAssets: assets.length,
    publishedCandidates: result.candidates.length,
    executionDurationMs: Date.now() - startedAt
  };

  atomicWriteJson(OUTPUT_FILE, result);

  const stateCounts = {};
  for (const c of result.candidates) {
    stateCounts[c.state] = (stateCounts[c.state] ?? 0) + 1;
  }

  console.log(
    `\n[EARLY-LONG] Qualified candidates: ${result.candidates.length}`
  );

  if (Object.keys(stateCounts).length) {
    console.log(
      `[EARLY-LONG] By state: ${Object.entries(stateCounts)
        .map(([s, c]) => `${s}: ${c}`)
        .join(' | ')}`
    );
  }

  result.candidates.forEach((c, idx) => {
    console.log(
      `[EARLY-LONG] ${idx + 1}. ${c.symbol} | ${c.state} | Score: ${c.score} | Room: ${c.roomPct}% | Vol: ${c.volumeRatio3vs20}x | Pos: ${c.pricePositionPct}%`
    );
  });

  if (result.candidates.length === 0) {
    console.log(
      '[EARLY-LONG] No asset matches the early-long pattern in this scan.'
    );
  }

  console.log(`\n[EARLY-LONG] Output saved to ${OUTPUT_FILE}`);
  console.log(
    `[EARLY-LONG] Completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
  );
  console.log('======================================================\n');
}

main().catch(error => {
  console.error('\n[EARLY-LONG] FATAL ERROR:', error);
  process.exit(1);
});
