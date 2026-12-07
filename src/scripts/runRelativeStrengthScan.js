/**
 * src/scripts/runRelativeStrengthScan.js
 *
 * Fetches the complete eligible Gate USDT futures universe,
 * analyzes every asset against BTC on 1h and 4h, and writes
 * the strongest relative-strength leaders.
 *
 * The scanner also maintains a compact rolling rank-history
 * inside data/relative-strength-scan-state.json so the web
 * dashboard can draw each asset's rank path over time.
 *
 * Equity, edge-ETF, leveraged, and other non-crypto contract
 * types are excluded with a precise and documented filter.
 * The full exclusion report is saved in
 * data/excluded-assets.json so future adjustments are simple.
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

const CANDLE_CONCURRENCY = 4;
const CANDLE_DELAY_MS = 180;
const ASSET_BATCH_SIZE = 6;

const MAX_LEADERS_PER_LIST = 50;

const MAX_RANK_SNAPSHOTS = 300;
const MIN_SNAPSHOT_INTERVAL_MS =
  60 * 60 * 1000;
const MIN_SNAPSHOT_GUARD_MS =
  60 * 1000;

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
const EXCLUDED_REPORT_FILE = path.join(
  DATA_DIR,
  'excluded-assets.json'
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

const STABLECOIN_AND_FIAT_SYMBOLS = new Set([
  'USDT', 'USDC', 'USDE', 'FDUSD', 'TUSD',
  'DAI', 'FRAX', 'USDP', 'GUSD', 'PYUSD',
  'BUSD', 'EUR', 'EURI', 'AEUR', 'XUSD',
  'USD'
]);

const COMMODITY_AND_METAL_SYMBOLS = new Set([
  'XAUT', 'PAXG', 'XAU', 'XAG', 'PAX',
  'GOLD', 'SILVER',
  'OIL', 'WTI', 'BRENT', 'CL', 'NG'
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

const EQUITY_SYMBOLS_BLACKLIST = new Set([
  // Semiconductors and chips
  'KIOXIA', 'HYGON', 'MCHP', 'INTW',
  'AMD', 'NVDA', 'ARM', 'TSM', 'ASML',
  'MU', 'INTC', 'QCOM', 'AVGO', 'BRCM',

  // Tech / AI / enterprise names
  'ACCELINK', 'SUNGROW', 'ZHIPU', 'ZHIPUHKD',
  'LENOVO', 'SINOCERA', 'YJTECH', 'SHITECH',
  'AMEC', 'SSTECH', 'OPENAI', 'KORU',

  // EV / automotive
  'GEELY', 'NIO', 'XPEV', 'RIVN',
  'LCID', 'F', 'GM',

  // Bitcoin miners
  'CIFR', 'MARA', 'RIOT', 'HUT',
  'BITF', 'CLSK',

  // Healthcare / pharma
  'HIMS', 'PFE', 'JNJ',

  // Banks and finance
  'JPM', 'GS', 'MS', 'BAC',
  'WFC', 'C', 'AXP',

  // Big tech
  'AAPL', 'TSLA', 'MSFT', 'AMZN',
  'META', 'GOOGL', 'GOOG',
  'NFLX', 'HOOD', 'COIN', 'MSTR',

  // Other stocks
  'PLTR', 'IREN', 'AXTI', 'AAOI',
  'DELL', 'ORCL', 'QCOM', 'UBER',
  'LYFT', 'DIS', 'SBUX', 'WMT',
  'BA', 'GE', 'PYPL', 'SQ',

  // ETFs and funds (already in INDEX_SYMBOLS but kept here
  // for safety when base symbol appears without _USDT)
  'SPY', 'QQQ', 'DIA', 'IWM'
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

function atomicWriteCompactJson(
  filePath,
  value
) {
  ensureDir(filePath);

  const tempPath = `${filePath}.tmp`;

  fs.writeFileSync(
    tempPath,
    JSON.stringify(value),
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
              'RelativeStrengthScanner/1.5'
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
          `[GATE] ${response.status}; retry ${attempt}/${retries - 1} in ${delay}ms`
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

function hasNonLatinCharacters(value) {
  return /[^\x00-\x7F]/u.test(
    String(value ?? '')
  );
}

function isExcludedAsset(contract) {
  const upperContract =
    String(contract ?? '')
      .toUpperCase();

  const baseSymbol =
    getBaseSymbol(contract);

  if (
    hasNonLatinCharacters(
      upperContract
    )
  ) {
    return {
      excluded: true,
      reason:
        'non_latin_symbol_name'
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

  if (
    STABLECOIN_AND_FIAT_SYMBOLS.has(
      upperContract
    ) ||
    STABLECOIN_AND_FIAT_SYMBOLS.has(
      baseSymbol
    )
  ) {
    return {
      excluded: true,
      reason:
        'stablecoin_or_fiat'
    };
  }

  if (
    COMMODITY_AND_METAL_SYMBOLS.has(
      baseSymbol
    )
  ) {
    return {
      excluded: true,
      reason:
        'commodity_or_metal'
    };
  }

  if (
    INDEX_SYMBOLS.has(
      baseSymbol
    )
  ) {
    return {
      excluded: true,
      reason:
        'index_or_etf'
    };
  }

  if (
    EQUITY_SYMBOLS_BLACKLIST.has(
      baseSymbol
    )
  ) {
    return {
      excluded: true,
      reason:
        'equity_symbol'
    };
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
          'leveraged_product'
      };
    }
  }

  for (
    const pattern of EQUITY_SUFFIX_PATTERNS
  ) {
    if (
      pattern.test(baseSymbol)
    ) {
      return {
        excluded: true,
        reason:
          'equity_suffix_hkd'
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
  const exclusionCounts = {};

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
        reason: 'in_delisting'
      });
      exclusionCounts['in_delisting'] =
        (exclusionCounts['in_delisting'] ?? 0) + 1;
      continue;
    }

    const exclusion =
      isExcludedAsset(contract);

    if (exclusion.excluded) {
      excluded.push({
        symbol: contract,
        reason: exclusion.reason
      });
      exclusionCounts[exclusion.reason] =
        (exclusionCounts[exclusion.reason] ?? 0) + 1;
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
        reason: 'missing_quote_volume'
      });
      exclusionCounts['missing_quote_volume'] =
        (exclusionCounts['missing_quote_volume'] ?? 0) + 1;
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

  const reasonBreakdown = Object.entries(
    exclusionCounts
  )
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(' | ');

  if (reasonBreakdown) {
    console.log(
      `[RS SCAN] Exclusion reasons: ${reasonBreakdown}`
    );
  }

  return {
    eligible,
    excluded,
    exclusionCounts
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
    await sleep(
      CANDLE_DELAY_MS
    );

    releaseSlot();
  }
}

async function fetchTimeframes(
  contract
) {
  const [
    candles1h,
    candles4h
  ] = await Promise.all([
    fetchCandles(contract, '1h'),
    fetchCandles(contract, '4h')
  ]);

  return {
    '1h': candles1h,
    '4h': candles4h
  };
}

async function fetchBtcCandles() {
  const [
    candles1h,
    candles4h
  ] = await Promise.all([
    fetchCandles('BTC_USDT', '1h'),
    fetchCandles('BTC_USDT', '4h')
  ]);

  return {
    '1h': candles1h,
    '4h': candles4h
  };
}

function buildRankSnapshot(
  longLeaders,
  shortLeaders
) {
  return {
    t: new Date().toISOString(),
    long: (longLeaders || []).map(
      (leader, index) => ({
        s: leader.symbol,
        r: index + 1,
        sc: Number(
          Number(leader.score).toFixed(1)
        )
      })
    ),
    short: (shortLeaders || []).map(
      (leader, index) => ({
        s: leader.symbol,
        r: index + 1,
        sc: Number(
          Number(leader.score).toFixed(1)
        )
      })
    )
  };
}

function updateRankHistory(
  existingSnapshots,
  newSnapshot
) {
  const snapshots = Array.isArray(
    existingSnapshots
  )
    ? [...existingSnapshots]
    : [];

  const last =
    snapshots[snapshots.length - 1];

  if (last) {
    const lastTime =
      new Date(last.t).getTime();

    const newTime =
      new Date(newSnapshot.t).getTime();

    if (
      Number.isFinite(lastTime) &&
      Number.isFinite(newTime)
    ) {
      const timeDiff =
        newTime - lastTime;

      if (
        timeDiff <
        MIN_SNAPSHOT_GUARD_MS
      ) {
        return snapshots;
      }

      const identicalLeaders =
        JSON.stringify(
          last.long ?? []
        ) ===
        JSON.stringify(
          newSnapshot.long ?? []
        ) &&
        JSON.stringify(
          last.short ?? []
        ) ===
        JSON.stringify(
          newSnapshot.short ?? []
        );

      if (
        identicalLeaders &&
        timeDiff <
        MIN_SNAPSHOT_INTERVAL_MS
      ) {
        return snapshots;
      }
    }
  }

  snapshots.push(newSnapshot);

  if (
    snapshots.length >
    MAX_RANK_SNAPSHOTS
  ) {
    return snapshots.slice(
      -MAX_RANK_SNAPSHOTS
    );
  }

  return snapshots;
}

async function fetchAllAssetsInBatches(
  eligibleAssets
) {
  const assets = [];
  const total = eligibleAssets.length;

  for (
    let start = 0;
    start < total;
    start += ASSET_BATCH_SIZE
  ) {
    const batch = eligibleAssets.slice(
      start,
      start + ASSET_BATCH_SIZE
    );

    const batchResults =
      await Promise.all(
        batch.map(async asset => {
          try {
            const candles =
              await fetchTimeframes(
                asset.symbol
              );

            return {
              symbol: asset.symbol,
              candles
            };
          } catch (error) {
            console.warn(
              `[RS SCAN] Skipping ${asset.symbol}: ${error.message}`
            );

            return null;
          }
        })
      );

    for (const result of batchResults) {
      if (result) assets.push(result);
    }

    const processed = Math.min(
      start + ASSET_BATCH_SIZE,
      total
    );

    if (
      processed % 60 === 0 ||
      processed === total
    ) {
      console.log(
        `[RS SCAN] Progress: ${processed}/${total} assets`
      );
    }
  }

  return assets;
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

  atomicWriteJson(
    EXCLUDED_REPORT_FILE,
    {
      generatedAt: new Date().toISOString(),
      summary: {
        eligible: universe.eligible.length,
        excluded: universe.excluded.length,
        reasonCounts: universe.exclusionCounts
      },
      excluded: universe.excluded
    }
  );

  console.log(
    `[RS SCAN] Exclusion report saved: ${EXCLUDED_REPORT_FILE}`
  );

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
    '[RS SCAN] Fetching 1h/4h candles for every eligible asset...'
  );

  const assets =
    await fetchAllAssetsInBatches(
      universe.eligible
    );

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
        maxLeaders: MAX_LEADERS_PER_LIST
      }
    );

  const output = {
    generatedAt:
      new Date().toISOString(),
    timeframes: TIMEFRAMES,
    methodology: {
      ...analysis.methodology,
      listPolicy: {
        maximumPerList:
          MAX_LEADERS_PER_LIST,
        guaranteedFillWhenEligibleAssetsExist:
          false,
        padding: 'never',
        matchQualities: [
          'CONFIRMED',
          'PARTIAL',
          'FALLBACK'
        ]
      },
      exclusionPolicy: {
        description:
          'Stablecoins, fiat pairs, commodities, metals, indices, ETFs, equities (including all HK-listed tickers), leveraged/inverse products, and non-Latin contract names are excluded before analysis. Only crypto contracts proceed to relative-strength scoring.',
        excludedCount:
          universe.excluded.length,
        reasonCounts:
          universe.exclusionCounts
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
        analysis.longLeaders.length,
      shortLeaders:
        analysis.shortLeaders.length,
      maximumPerList:
        MAX_LEADERS_PER_LIST,
      executionDurationMs:
        Date.now() - startedAt
    },
    longLeaders:
      analysis.longLeaders,
    shortLeaders:
      analysis.shortLeaders,
    excludedAssets:
      universe.excluded,
    skipped:
      analysis.skipped
  };

  const previousState =
    readJson(STATE_FILE);

  const existingRankSnapshots =
    Array.isArray(
      previousState?.rankHistory?.snapshots
    )
      ? previousState.rankHistory.snapshots
      : [];

  const newSnapshot =
    buildRankSnapshot(
      output.longLeaders,
      output.shortLeaders
    );

  const rankSnapshots =
    updateRankHistory(
      existingRankSnapshots,
      newSnapshot
    );

  const latestRankSnapshot =
    rankSnapshots[rankSnapshots.length - 1] ??
    null;

  const state = {
    generatedAt:
      output.generatedAt,
    fingerprint:
      JSON.stringify({
        btc: output.btc.candles,
        longLeaders:
          output.longLeaders.map(item => [
            item.symbol,
            item.direction,
            item.score,
            item.state,
            item.matchQuality
          ]),
        shortLeaders:
          output.shortLeaders.map(item => [
            item.symbol,
            item.direction,
            item.score,
            item.state,
            item.matchQuality
          ]),
        latestRankSnapshotTime:
          latestRankSnapshot?.t ?? null,
        rankSnapshotCount:
          rankSnapshots.length
      }),
    summary:
      output.summary,
    rankHistory: {
      updatedAt:
        output.generatedAt,
      snapshots:
        rankSnapshots
    }
  };

  const changed =
    !previousState ||
    previousState.fingerprint !==
      state.fingerprint;

  atomicWriteJson(
    OUTPUT_FILE,
    output
  );

  atomicWriteCompactJson(
    STATE_FILE,
    state
  );

  console.log(
    '\n[RS SCAN] Long leaders:'
  );

  if (output.longLeaders.length === 0) {
    console.log(
      '  (none qualified in this market)'
    );
  } else {
    output.longLeaders.forEach(
      (item, index) => {
        console.log(
          `${index + 1}. ${item.symbol} | ${item.direction} | Score: ${item.score} | State: ${item.state} | Quality: ${item.matchQuality}`
        );
      }
    );
  }

  console.log(
    '\n[RS SCAN] Short leaders:'
  );

  if (output.shortLeaders.length === 0) {
    console.log(
      '  (none qualified in this market)'
    );
  } else {
    output.shortLeaders.forEach(
      (item, index) => {
        console.log(
          `${index + 1}. ${item.symbol} | ${item.direction} | Score: ${item.score} | State: ${item.state} | Quality: ${item.matchQuality}`
        );
      }
    );
  }

  console.log(
    `\n[RS SCAN] Output saved: ${OUTPUT_FILE}`
  );
  console.log(
    `[RS SCAN] Long leaders published: ${output.longLeaders.length}/${MAX_LEADERS_PER_LIST}`
  );
  console.log(
    `[RS SCAN] Short leaders published: ${output.shortLeaders.length}/${MAX_LEADERS_PER_LIST}`
  );
  console.log(
    `[RS SCAN] Rank history snapshots retained: ${rankSnapshots.length}`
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
