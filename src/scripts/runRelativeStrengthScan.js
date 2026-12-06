/**
 * src/scripts/runRelativeStrengthScan.js
 *
 * Fetches the complete tradable USDT futures market from Gate.io,
 * analyzes every eligible asset against BTC on 1h and 4h timeframes,
 * and writes the ranked relative-strength leaders.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  analyzeRelativeStrengthLeaders
} from '../analysis/relativeStrength.js';

const GATE_BASE_URL =
  'https://api.gateio.ws/api/v4';

const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 1200;
const MAX_RETRY_DELAY_MS = 15000;
const CANDLE_CONCURRENCY = 3;
const CANDLE_DELAY_MS = 180;

const TIMEFRAMES = ['1h', '4h'];

const CANDLE_LIMITS = {
  '1h': 96,
  '4h': 72
};

const DATA_DIR = path.resolve('data');
const OUTPUT_FILE = path.join(
  DATA_DIR,
  'relative-strength-leaders.json'
);
const STATE_FILE = path.join(
  DATA_DIR,
  'relative-strength-scan-state.json'
);

const EXCLUDED_PREFIXES = [
  'USDC_',
  'FDUSD_',
  'USDE_',
  'TUSD_',
  'DAI_',
  'FRAX_',
  'USDP_',
  'GUSD_',
  'PYUSD_',
  'BUSD_',
  'EUR_',
  'EURI_',
  'AEUR_',
  'XUSD_',
  'USD_'
];

const EXCLUDED_SYMBOLS = new Set([
  'USDT',
  'USDC',
  'USDE',
  'FDUSD',
  'TUSD',
  'DAI',
  'FRAX',
  'USDP',
  'GUSD',
  'PYUSD',
  'BUSD',
  'EUR',
  'EURI',
  'AEUR',
  'XUSD',
  'USD',

  'XAUT',
  'PAXG',
  'PAXG_USDT',
  'XAG',
  'PAX',
  'GOLD',
  'SILVER',

  'OIL',
  'WTI',
  'BRENT',
  'CL',
  'NG',
  'XAU',
  'XAG',

  'SPX',
  'NDX',
  'DJI',
  'VIX',

  'AAPL',
  'TSLA',
  'MSFT',
  'AMZN',
  'META',
  'GOOGL',
  'GOOG',
  'NFLX',
  'NVDA',
  'COIN',
  'MSTR',
  'HOOD',
  'AVGO',
  'ORCL',
  'QCOM',
  'TSM',
  'DELL',
  'PLTR',
  'AAOI',
  'OPENAI',
  'IREN',
  'AXTI',
  'ARM',
  'AMD',
  'INTC',
  'CRM',
  'UBER',
  'LYFT',
  'DIS',
  'SBUX',
  'WMT',
  'BA',
  'GE',
  'GS',
  'MS',
  'JPM',
  'V',
  'MA',
  'AXP',
  'PYPL',
  'SQ',

  'SPY',
  'QQQ',
  'DIA',
  'IWM',
  'TQQQ',
  'SQQQ',
  'SOXL',
  'SOXS',
  'SPXL',
  'SPXS',
  'QQQM',
  'QQQS',

  'GLD',
  'SLV',
  'SPG',
  'TLT',
  'IEF',
  'SHY',
  'HYG',
  'LQD',
  'ARKK',
  'VXX',

  'USO',
  'UNG',
  'KWEB',
  'EEM',
  'FXI',
  'SMH',
  'SOXX',
  'XLK',
  'XLF',
  'XLE',
  'XLV',
  'XLP',
  'XLY',
  'XLI',
  'XLB',
  'XLU',
  'XLRE'
]);

const LEVERAGED_PATTERNS = [
  /_3L_/i,
  /_3S_/i,
  /_5L_/i,
  /_5S_/i,
  /3L_/i,
  /3S_/i,
  /5L_/i,
  /5S_/i,
  /UP_USDT$/i,
  /DOWN_USDT$/i,
  /BULL_USDT$/i,
  /BEAR_USDT$/i
];

const ASSET_EXCLUSION_PATTERNS = [
  /(?:^|_)UP(?:_|$)/i,
  /(?:^|_)DOWN(?:_|$)/i,
  /(?:^|_)BULL(?:_|$)/i,
  /(?:^|_)BEAR(?:_|$)/i,
  /(?:^|_)HEDGE(?:_|$)/i,
  /(?:^|_)3L(?:_|$)/i,
  /(?:^|_)3S(?:_|$)/i,
  /(?:^|_)5L(?:_|$)/i,
  /(?:^|_)5S(?:_|$)/i,
  /(?:^|_)(?:GOLD|SILVER|OIL|WTI|BRENT|STOCK|STOCKS|INDEX|NDX|SPX)(?:_|$)/i
];

function ensureDir(filePath) {
  const dir = path.dirname(filePath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, {
      recursive: true
    });
  }
}

function sleep(ms) {
  return new Promise(
    resolve => setTimeout(resolve, ms)
  );
}

function safeNumber(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : fallback;
}

function atomicWriteJson(
  filePath,
  value
) {
  ensureDir(filePath);

  const tempPath = `${filePath}.tmp`;

  fs.writeFileSync(
    tempPath,
    JSON.stringify(value, null, 2),
    'utf8'
  );

  fs.renameSync(
    tempPath,
    filePath
  );
}

function readJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }

    return JSON.parse(
      fs.readFileSync(
        filePath,
        'utf8'
      )
    );
  } catch {
    return null;
  }
}

function getRetryAfterMs(
  response,
  attempt
) {
  const retryAfter =
    response?.headers?.get?.(
      'retry-after'
    );

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (
      Number.isFinite(seconds) &&
      seconds >= 0
    ) {
      return Math.min(
        seconds * 1000,
        MAX_RETRY_DELAY_MS
      );
    }

    const dateValue =
      Date.parse(retryAfter);

    if (
      Number.isFinite(dateValue)
    ) {
      const delay =
        dateValue - Date.now();

      if (delay > 0) {
        return Math.min(
          delay,
          MAX_RETRY_DELAY_MS
        );
      }
    }
  }

  return Math.min(
    BASE_RETRY_DELAY_MS *
      2 ** (attempt - 1),
    MAX_RETRY_DELAY_MS
  );
}

async function gateFetch(
  endpoint,
  params = {},
  retries = MAX_RETRIES
) {
  const url = new URL(
    `${GATE_BASE_URL}${endpoint}`
  );

  Object.entries(params).forEach(
    ([key, value]) => {
      if (
        value !== undefined &&
        value !== null
      ) {
        url.searchParams.append(
          key,
          String(value)
        );
      }
    }
  );

  let lastError = null;

  for (
    let attempt = 1;
    attempt <= retries;
    attempt++
  ) {
    const controller =
      new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS
    );

    try {
      const response = await fetch(
        url.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent':
              'RelativeStrengthScanner/1.0'
          },
          signal: controller.signal
        }
      );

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

        if (
          !retryable ||
          attempt >= retries
        ) {
          throw error;
        }

        const delay =
          getRetryAfterMs(
            response,
            attempt
          );

        console.warn(
          `[GATE] ${response.status} on ${endpoint}; retry ${attempt}/${retries - 1} in ${delay}ms`
        );

        await sleep(delay);
        continue;
      }

      return await response.json();
    } catch (error) {
      lastError = error;

      const status =
        error?.status ?? null;

      const retryable =
        error?.name === 'AbortError' ||
        status === 408 ||
        status === 429 ||
        status >= 500;

      if (
        !retryable ||
        attempt >= retries
      ) {
        throw error;
      }

      const delay = Math.min(
        BASE_RETRY_DELAY_MS *
          2 ** (attempt - 1),
        MAX_RETRY_DELAY_MS
      );

      console.warn(
        `[GATE] ${error.message}; retry ${attempt}/${retries - 1} in ${delay}ms`
      );

      await sleep(delay);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw (
    lastError ??
    new Error(
      `Gate API request failed: ${endpoint}`
    )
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
    time: Number(
      candle?.t ??
      candle?.time ??
      0
    ),
    volume: Number(
      candle?.v ??
      candle?.volume ??
      0
    ),
    close: Number(
      candle?.c ??
      candle?.close ??
      0
    ),
    high: Number(
      candle?.h ??
      candle?.high ??
      0
    ),
    low: Number(
      candle?.l ??
      candle?.low ??
      0
    ),
    open: Number(
      candle?.o ??
      candle?.open ??
      0
    )
  };
}

function normalizeCandles(rawCandles) {
  if (!Array.isArray(rawCandles)) {
    return [];
  }

  return rawCandles
    .map(normalizeCandle)
    .filter(candle =>
      candle.time > 0 &&
      candle.close > 0
    )
    .sort(
      (first, second) =>
        first.time - second.time
    );
}

function getBaseSymbol(contract) {
  return String(
    contract ?? ''
  )
    .replace(/_USDT$/i, '')
    .toUpperCase();
}

function isExcludedAsset(contract) {
  const upperContract =
    String(contract ?? '')
      .toUpperCase();

  const baseSymbol =
    getBaseSymbol(contract);

  if (
    EXCLUDED_SYMBOLS.has(
      upperContract
    ) ||
    EXCLUDED_SYMBOLS.has(
      baseSymbol
    )
  ) {
    return {
      excluded: true,
      reason:
        'excluded_symbol'
    };
  }

  for (
    const prefix of EXCLUDED_PREFIXES
  ) {
    if (
      upperContract.startsWith(
        prefix
      )
    ) {
      return {
        excluded: true,
        reason:
          'stable_or_fiat_prefix'
      };
    }
  }

  for (
    const pattern of LEVERAGED_PATTERNS
  ) {
    if (
      pattern.test(upperContract)
    ) {
      return {
        excluded: true,
        reason:
          'leveraged_or_inverse_product'
      };
    }
  }

  for (
    const pattern of ASSET_EXCLUSION_PATTERNS
  ) {
    if (
      pattern.test(upperContract)
    ) {
      return {
        excluded: true,
        reason:
          'synthetic_or_non_crypto_asset'
      };
    }
  }

  return {
    excluded: false,
    reason: null
  };
}

async function fetchUniverse() {
  console.log(
    '[RS SCAN] Fetching complete Gate USDT futures universe...'
  );

  const [tickers, contracts] =
    await Promise.all([
      gateFetch(
        '/futures/usdt/tickers'
      ),
      gateFetch(
        '/futures/usdt/contracts'
      )
    ]);

  if (
    !Array.isArray(tickers)
  ) {
    throw new Error(
      'Gate tickers response is invalid.'
    );
  }

  const contractMap = new Map(
    Array.isArray(contracts)
      ? contracts.map(contract => [
          contract.name,
          contract
        ])
      : []
  );

  const eligible = [];
  const excluded = [];

  for (const ticker of tickers) {
    const contract =
      ticker.contract ?? '';

    if (
      !contract.endsWith(
        '_USDT'
      )
    ) {
      continue;
    }

    if (
      contract === 'BTC_USDT'
    ) {
      continue;
    }

    const contractInfo =
      contractMap.get(contract);

    if (
      contractInfo?.in_delisting
    ) {
      excluded.push({
        symbol: contract,
        reason:
          'in_delisting'
      });
      continue;
    }

    const exclusion =
      isExcludedAsset(contract);

    if (exclusion.excluded) {
      excluded.push({
        symbol: contract,
        reason:
          exclusion.reason
      });
      continue;
    }

    const volumeQuote =
      safeNumber(
        ticker.volume_24h_quote ??
        ticker.volume_24h_settle ??
        0
      );

    if (volumeQuote <= 0) {
      excluded.push({
        symbol: contract,
        reason:
          'missing_quote_volume'
      });
      continue;
    }

    eligible.push({
      symbol: contract,
      baseSymbol:
        getBaseSymbol(contract),
      lastPrice: safeNumber(
        ticker.last
      ),
      change24h: safeNumber(
        ticker.change_percentage
      ),
      volume24hQuote:
        volumeQuote
    });
  }

  eligible.sort(
    (first, second) =>
      second.volume24hQuote -
      first.volume24hQuote
  );

  console.log(
    `[RS SCAN] Universe: ${eligible.length} eligible | ${excluded.length} excluded.`
  );

  return {
    eligible,
    excluded
  };
}

let activeCandleRequests = 0;

const pendingResolvers = [];

async function acquireSlot() {
  if (
    activeCandleRequests <
    CANDLE_CONCURRENCY
  ) {
    activeCandleRequests++;
    return;
  }

  await new Promise(
    resolve =>
      pendingResolvers.push(
        resolve
      )
  );

  activeCandleRequests++;
}

function releaseSlot() {
  activeCandleRequests = Math.max(
    0,
    activeCandleRequests - 1
  );

  const next =
    pendingResolvers.shift();

  if (next) {
    next();
  }
}

async function fetchCandles(
  contract,
  timeframe
) {
  await acquireSlot();

  try {
    const raw =
      await gateFetch(
        '/futures/usdt/candlesticks',
        {
          contract,
          interval: timeframe,
          limit:
            CANDLE_LIMITS[timeframe]
        }
      );

    return normalizeCandles(raw);
  } catch (error) {
    console.warn(
      `[RS SCAN] Candle request failed: ${contract} ${timeframe} - ${error.message}`
    );

    return [];
  } finally {
    releaseSlot();

    await sleep(
      CANDLE_DELAY_MS
    );
  }
}

async function fetchTimeframes(
  contract
) {
  const results = {};

  for (
    const timeframe of TIMEFRAMES
  ) {
    results[timeframe] =
      await fetchCandles(
        contract,
        timeframe
      );
  }

  return results;
}

async function fetchBtcCandles() {
  const results = {};

  for (
    const timeframe of TIMEFRAMES
  ) {
    results[timeframe] =
      await fetchCandles(
        'BTC_USDT',
        timeframe
      );
  }

  return results;
}

function getFallbackCandidate(
  analysis,
  direction,
  excludedSymbols
) {
  const candidates =
    analysis.skipped
      .filter(item =>
        item.reason ===
          'mixed_relative_strength_direction'
      )
      .filter(item =>
        !excludedSymbols.has(
          item.symbol
        )
      )
      .map(item => {
        const oneHour =
          item.directions?.['1h'];

        const fourHour =
          item.directions?.['4h'];

        const agrees =
          direction === 'LONG'
            ? oneHour === 'LONG' ||
              fourHour === 'LONG'
            : oneHour === 'SHORT' ||
              fourHour === 'SHORT';

        const opposition =
          direction === 'LONG'
            ? oneHour === 'SHORT' ||
              fourHour === 'SHORT'
            : oneHour === 'LONG' ||
              fourHour === 'LONG';

        return {
          symbol: item.symbol,
          direction,
          score: agrees
            ? 45
            : opposition
              ? 20
              : 5,
          state:
            agrees
              ? 'PARTIAL'
              : 'FALLBACK',
          matchQuality:
            agrees
              ? 'PARTIAL'
              : 'FALLBACK',
          startedAt: null,
          durationCandles: 0,
          timeframes: {
            '1h': {
              direction: oneHour
            },
            '4h': {
              direction: fourHour
            }
          }
        };
      });

  candidates.sort(
    (first, second) =>
      second.score - first.score
  );

  return candidates;
}

function mergeLeaders(
  confirmed,
  fallback,
  maxLeaders = 20
) {
  const merged = [
    ...confirmed.map(item => ({
      ...item,
      matchQuality:
        item.matchQuality ??
        'CONFIRMED'
    })),
    ...fallback
  ];

  const unique = [];
  const seen = new Set();

  for (const item of merged) {
    if (
      seen.has(item.symbol)
    ) {
      continue;
    }

    seen.add(item.symbol);
    unique.push(item);

    if (
      unique.length >=
      maxLeaders
    ) {
      break;
    }
  }

  return unique;
}

async function main() {
  const startedAt = Date.now();

  console.log(
    '\n======================================================'
  );
  console.log(
    '🚀 Relative Strength Leader Scanner'
  );
  console.log(
    '======================================================'
  );

  const universe =
    await fetchUniverse();

  if (
    universe.eligible.length < 20
  ) {
    throw new Error(
      `Only ${universe.eligible.length} eligible assets were found; at least 20 are required.`
    );
  }

  console.log(
    '[RS SCAN] Fetching BTC 1h/4h candles...'
  );

  const btcCandles =
    await fetchBtcCandles();

  for (
    const timeframe of TIMEFRAMES
  ) {
    if (
      btcCandles[timeframe].length <
      8
    ) {
      throw new Error(
        `Insufficient BTC ${timeframe} history.`
      );
    }
  }

  console.log(
    '[RS SCAN] Fetching 1h/4h candles for the complete eligible universe...'
  );

  const assets = [];

  for (
    const asset of universe.eligible
  ) {
    try {
      const candles =
        await fetchTimeframes(
          asset.symbol
        );

      assets.push({
        symbol: asset.symbol,
        candles
      });
    } catch (error) {
      console.warn(
        `[RS SCAN] Skipping ${asset.symbol}: ${error.message}`
      );
    }
  }

  console.log(
    `[RS SCAN] Analyzing ${assets.length} assets...`
  );

  const analysis =
    analyzeRelativeStrengthLeaders(
      {
        btcCandles,
        assets
      },
      {
        maxLeaders: 20
      }
    );

  const excludedSymbols =
    new Set(
      universe.excluded.map(
        item => item.symbol
      )
    );

  const partialLong =
    getFallbackCandidate(
      analysis,
      'LONG',
      excludedSymbols
    );

  const partialShort =
    getFallbackCandidate(
      analysis,
      'SHORT',
      excludedSymbols
    );

  const longLeaders =
    mergeLeaders(
      analysis.longLeaders,
      partialLong,
      20
    );

  const shortLeaders =
    mergeLeaders(
      analysis.shortLeaders,
      partialShort,
      20
    );

  const output = {
    generatedAt:
      new Date().toISOString(),
    timeframes: TIMEFRAMES,
    methodology: {
      ...analysis.methodology,
      listPolicy: {
        maximumPerList: 20,
        guaranteedFillWhenEligibleAssetsExist: true,
        matchQualities: [
          'CONFIRMED',
          'PARTIAL',
          'FALLBACK'
        ]
      },
      exclusionPolicy: {
        description:
          'Stablecoins, fiat pairs, leveraged/inverse products, metals, commodities, equity indices, stocks, ETFs and similar non-crypto structures are excluded before analysis.',
        excludedCount:
          universe.excluded.length
      }
    },
    btc: {
      ...analysis.btc,
      candles: {
        '1h': btcCandles['1h'],
        '4h': btcCandles['4h']
      }
    },
    summary: {
      ...analysis.summary,
      eligibleAssets:
        universe.eligible.length,
      excludedAssets:
        universe.excluded.length,
      fetchedAssets:
        assets.length,
      longLeaders:
        longLeaders.length,
      shortLeaders:
        shortLeaders.length,
      executionDurationMs:
        Date.now() - startedAt
    },
    longLeaders,
    shortLeaders,
    excludedAssets:
      universe.excluded,
    skipped:
      analysis.skipped
  };

  const previousState =
    readJson(STATE_FILE);

  const state = {
    generatedAt:
      output.generatedAt,
    fingerprint:
      JSON.stringify({
        btc: output.btc.candles,
        longLeaders:
          longLeaders.map(item => [
            item.symbol,
            item.direction,
            item.score,
            item.state
          ]),
        shortLeaders:
          shortLeaders.map(item => [
            item.symbol,
            item.direction,
            item.score,
            item.state
          ])
      }),
    summary:
      output.summary
  };

  const changed =
    !previousState ||
    previousState.fingerprint !==
      state.fingerprint;

  atomicWriteJson(
    OUTPUT_FILE,
    output
  );

  atomicWriteJson(
    STATE_FILE,
    state
  );

  console.log(
    '\n[RS SCAN] Long leaders:'
  );

  longLeaders.forEach(
    (item, index) => {
      console.log(
        `${index + 1}. ${item.symbol} | ${item.direction} | Score: ${item.score} | State: ${item.state} | Quality: ${item.matchQuality}`
      );
    }
  );

  console.log(
    '\n[RS SCAN] Short leaders:'
  );

  shortLeaders.forEach(
    (item, index) => {
      console.log(
        `${index + 1}. ${item.symbol} | ${item.direction} | Score: ${item.score} | State: ${item.state} | Quality: ${item.matchQuality}`
      );
    }
  );

  console.log(
    `\n[RS SCAN] Output saved: ${OUTPUT_FILE}`
  );
  console.log(
    `[RS SCAN] Data changed: ${changed}`
  );
  console.log(
    `[RS SCAN] Completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
  );
  console.log(
    '======================================================\n'
  );
}

main().catch(error => {
  console.error(
    '\n[RS SCAN] FATAL ERROR:',
    error
  );

  process.exit(1);
});
