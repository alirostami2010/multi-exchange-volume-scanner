import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';

import {
  requestGate,
  normalizeCandle,
  requireArray,
  mapPool,
} from '../services/gate.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const CHUNK_HOURS = 1000;
const CONCURRENCY = 2;

const LOOKBACK_DAYS = Number(
  process.env.LAB_LOOKBACK_DAYS ?? 410
);

const MARKET_LIMIT = Number(
  process.env.LAB_MARKET_LIMIT ?? 0
);

const CAPTURE_SNAPSHOTS =
  process.env.LAB_CAPTURE_SNAPSHOTS !== '0';

if (
  !Number.isInteger(LOOKBACK_DAYS) ||
  LOOKBACK_DAYS < 1 ||
  LOOKBACK_DAYS > 410
) {
  throw new Error(
    'LAB_LOOKBACK_DAYS must be an integer from 1 to 410.'
  );
}

if (
  !Number.isInteger(MARKET_LIMIT) ||
  MARKET_LIMIT < 0
) {
  throw new Error(
    'LAB_MARKET_LIMIT must be 0 or a positive integer.'
  );
}

const runId = [
  process.env.GITHUB_RUN_ID ?? Date.now(),
  process.env.GITHUB_RUN_ATTEMPT ?? '1',
].join('-');

const OUTPUT_DIR = path.resolve(
  process.cwd(),
  'data',
  'lab',
  'collections',
  runId
);

const MARKETS_DIR = path.join(
  OUTPUT_DIR,
  'markets'
);

const PROGRESS_FILE = path.join(
  OUTPUT_DIR,
  'progress.ndjson'
);

const iso = seconds =>
  new Date(seconds * 1000).toISOString();

const nowIso = () => new Date().toISOString();

function fileNameForSymbol(symbol) {
  const safeName = Buffer.from(symbol, 'utf8')
    .toString('base64url');

  return safeName + '.json.gz';
}

async function writeGzipJson(file, data) {
  const json = JSON.stringify(data);
  const compressed = gzipSync(
    Buffer.from(json, 'utf8')
  );

  const temp = file + '.tmp';

  await fs.writeFile(temp, compressed);
  await fs.rename(temp, file);

  return compressed.length;
}

/**
 * بررسی کیفیت کندل‌ها در بازه:
 * [from, toExclusive)
 */
function inspectWindow(raw, from, toExclusive) {
  const rows = requireArray(raw, 'candlesticks');
  const byTime = new Map();
  const conflicts = new Set();

  let invalidRows = 0;
  let misalignedRows = 0;
  let outsideWindowRows = 0;
  let duplicateRows = 0;

  for (const row of rows) {
    const candle = normalizeCandle(row);

    if (!candle) {
      invalidRows++;
      continue;
    }

    if (
      !Number.isInteger(candle.time) ||
      candle.time % HOUR !== 0
    ) {
      misalignedRows++;
      continue;
    }

    if (
      candle.time < from ||
      candle.time >= toExclusive
    ) {
      outsideWindowRows++;
      continue;
    }

    const signature = JSON.stringify([
      candle.open,
      candle.high,
      candle.low,
      candle.close,
      candle.volumeContracts,
      candle.quoteTurnover,
    ]);

    const existing = byTime.get(candle.time);

    if (existing) {
      duplicateRows++;

      if (existing.signature !== signature) {
        conflicts.add(candle.time);
      }

      continue;
    }

    byTime.set(candle.time, {
      candle,
      signature,
    });
  }

  const usable = [];
  const missing = [];

  for (
    let time = from;
    time < toExclusive;
    time += HOUR
  ) {
    const item = byTime.get(time);

    if (!item || conflicts.has(time)) {
      missing.push(time);
      continue;
    }

    usable.push(item.candle);
  }

  const expectedHours =
    (toExclusive - from) / HOUR;

  const completePrice =
    missing.length === 0 &&
    invalidRows === 0 &&
    misalignedRows === 0 &&
    conflicts.size === 0;

  const volumeQuality = {
    checkedHours: usable.length,

    missingContractsVolume: usable.filter(
      c => c.volumeContracts == null
    ).length,

    negativeContractsVolume: usable.filter(
      c =>
        c.volumeContracts != null &&
        c.volumeContracts < 0
    ).length,

    zeroContractsVolume: usable.filter(
      c => c.volumeContracts === 0
    ).length,

    missingQuoteTurnover: usable.filter(
      c => c.quoteTurnover == null
    ).length,

    negativeQuoteTurnover: usable.filter(
      c =>
        c.quoteTurnover != null &&
        c.quoteTurnover < 0
    ).length,

    zeroQuoteTurnover: usable.filter(
      c => c.quoteTurnover === 0
    ).length,
  };

  return {
    quality: {
      status:
        rows.length === 0
          ? 'NO_DATA_RETURNED'
          : completePrice
            ? 'COMPLETE_PRICE_CHECK'
            : 'INCOMPLETE_PRICE_CHECK',

      rawRows: rows.length,
      expectedHours,
      usableHours: usable.length,
      missingHours: missing.length,

      invalidRows,
      misalignedRows,
      outsideWindowRows,
      duplicateRows,
      conflictingHours: conflicts.size,

      firstMissingUtc:
        missing.slice(0, 5).map(iso),

      volumeQuality,
    },

    usableTimes: usable.map(c => c.time),
  };
}

function selfTest() {
  const from =
    Math.floor(1700000000 / HOUR) * HOUR;

  const end = from + 3 * HOUR;

  const rows = Array.from(
    { length: 3 },
    (_, index) => ({
      t: from + index * HOUR,
      o: '100',
      h: '101',
      l: '99',
      c: '100',
      v: index === 0 ? '0' : '1',
      sum: index === 0 ? '0' : '100',
    })
  );

  const good = inspectWindow(rows, from, end);

  assert.equal(good.quality.usableHours, 3);
  assert.equal(good.quality.missingHours, 0);

  assert.equal(
    good.quality.volumeQuality.zeroContractsVolume,
    1
  );

  const conflict = {
    ...rows[1],
    h: '102',
  };

  const bad = inspectWindow(
    [...rows.slice(1), conflict],
    from,
    end
  );

  assert.equal(
    bad.quality.conflictingHours,
    1
  );

  assert.equal(
    bad.quality.missingHours,
    2
  );

  console.log('[COLLECT SELF TEST] OK');
}

const EXTRA_SOURCES = [
  {
    name: 'funding_response_sample',
    endpoint: 'funding_rate',
    params: { limit: 100 },
  },
  {
    name: 'contract_stats_response_sample',
    endpoint: 'contract_stats',
    params: { limit: 100 },
  },
  {
    name: 'recent_trades_snapshot',
    endpoint: 'trades',
    params: { limit: 100 },
  },
  {
    name: 'order_book_snapshot',
    endpoint: 'order_book',
    params: { limit: 20 },
  },
];

async function collectExtraSources(symbol) {
  if (!CAPTURE_SNAPSHOTS) {
    return EXTRA_SOURCES.map(source => ({
      name: source.name,
      status: 'NOT_REQUESTED',
    }));
  }

  const results = [];

  for (const source of EXTRA_SOURCES) {
    const params = {
      contract: symbol,
      ...source.params,
    };

    try {
      const data = await requestGate(
        source.endpoint,
        params
      );

      results.push({
        name: source.name,
        endpoint: source.endpoint,
        params,
        receivedAtUtc: nowIso(),

        // ساختار و پوشش تاریخی هنوز بررسی نشده‌اند.
        status: 'HTTP_OK_SCHEMA_UNVERIFIED',

        data,
      });
    } catch (error) {
      results.push({
        name: source.name,
        endpoint: source.endpoint,
        params,
        receivedAtUtc: nowIso(),
        status: 'REQUEST_ERROR',
        error: String(error.message || error),
        data: null,
      });
    }
  }

  return results;
}

async function collectMarket(
  symbol,
  asOf,
  btcTimes = null,
  keepTimes = false
) {
  const from = asOf - LOOKBACK_DAYS * DAY;
  const windows = [];

  const ownTimes = keepTimes
    ? new Set()
    : null;

  const totals = {
    expectedHours: 0,
    usableHours: 0,
    missingHours: 0,
    uncheckedHours: 0,

    invalidRows: 0,
    misalignedRows: 0,
    duplicateRows: 0,
    conflictingHours: 0,

    volumeCheckedHours: 0,
    missingContractsVolume: 0,
    negativeContractsVolume: 0,
    zeroContractsVolume: 0,
    missingQuoteTurnover: 0,
    negativeQuoteTurnover: 0,
    zeroQuoteTurnover: 0,

    priceRequestErrors: 0,

    btcOverlapHours:
      btcTimes == null ? null : 0,
  };

  for (
    let windowFrom = from;
    windowFrom < asOf;
    windowFrom += CHUNK_HOURS * HOUR
  ) {
    const toExclusive = Math.min(
      asOf,
      windowFrom + CHUNK_HOURS * HOUR
    );

    const expectedHours =
      (toExclusive - windowFrom) / HOUR;

    totals.expectedHours += expectedHours;

    const params = {
      contract: symbol,
      interval: '1h',
      from: windowFrom,
      to: toExclusive - 1,
    };

    try {
      const raw = requireArray(
        await requestGate('candlesticks', params),
        'candlesticks'
      );

      const inspected = inspectWindow(
        raw,
        windowFrom,
        toExclusive
      );

      const q = inspected.quality;
      const v = q.volumeQuality;

      totals.usableHours += q.usableHours;
      totals.missingHours += q.missingHours;

      totals.invalidRows += q.invalidRows;
      totals.misalignedRows += q.misalignedRows;
      totals.duplicateRows += q.duplicateRows;
      totals.conflictingHours += q.conflictingHours;

      totals.volumeCheckedHours += v.checkedHours;

      totals.missingContractsVolume +=
        v.missingContractsVolume;

      totals.negativeContractsVolume +=
        v.negativeContractsVolume;

      totals.zeroContractsVolume +=
        v.zeroContractsVolume;

      totals.missingQuoteTurnover +=
        v.missingQuoteTurnover;

      totals.negativeQuoteTurnover +=
        v.negativeQuoteTurnover;

      totals.zeroQuoteTurnover +=
        v.zeroQuoteTurnover;

      for (const time of inspected.usableTimes) {
        if (ownTimes) {
          ownTimes.add(time);
        }

        if (btcTimes && btcTimes.has(time)) {
          totals.btcOverlapHours++;
        }
      }

      windows.push({
        params,
        fromUtc: iso(windowFrom),
        toUtcExclusive: iso(toExclusive),
        receivedAtUtc: nowIso(),
        quality: q,

        // داده خام برای بررسی و پردازش مجدد
        rows: raw,
      });
    } catch (error) {
      totals.priceRequestErrors++;
      totals.uncheckedHours += expectedHours;

      windows.push({
        params,
        fromUtc: iso(windowFrom),
        toUtcExclusive: iso(toExclusive),
        receivedAtUtc: nowIso(),
        quality: null,
        rows: null,
        error: String(error.message || error),
      });
    }
  }

  const extras = await collectExtraSources(symbol);

  const extraSummary = Object.fromEntries(
    extras.map(item => [
      item.name,
      item.status,
    ])
  );

  const priceComplete =
    totals.missingHours === 0 &&
    totals.uncheckedHours === 0 &&
    totals.invalidRows === 0 &&
    totals.misalignedRows === 0 &&
    totals.conflictingHours === 0;

  const fileName = fileNameForSymbol(symbol);
  const filePath = path.join(
    MARKETS_DIR,
    fileName
  );

  const compressedBytes = await writeGzipJson(
    filePath,
    {
      reportType: 'GATE_FUTURES_RAW_MARKET_DATA',
      version: '1.0',
      symbol,
      timeframe: '1h',
      asOfUtc: iso(asOf),
      collectedAtUtc: nowIso(),

      historyWindows: windows,
      extraResponses: extras,

      important:
        'Extra responses are raw and their historical coverage/schema are not validated.',
    }
  );

  return {
    summary: {
      symbol,
      fileName,

      priceStatus: priceComplete
        ? 'COMPLETE_PRICE_CHECK'
        : 'PARTIAL_OR_UNAVAILABLE',

      totals,
      extraSummary,
      compressedBytes,
    },

    times: ownTimes,
  };
}

let progressQueue = Promise.resolve();

async function appendProgress(item) {
  const line = JSON.stringify(item) + '\n';

  const next = progressQueue.then(() =>
    fs.appendFile(
      PROGRESS_FILE,
      line,
      'utf8'
    )
  );

  progressQueue = next.catch(() => {});
  await next;
}

async function main() {
  selfTest();

  await fs.mkdir(MARKETS_DIR, {
    recursive: true,
  });

  const startedAt = Date.now();

  const contracts = requireArray(
    await requestGate('contracts'),
    'contracts'
  );

  const contractsReceivedAtUtc = nowIso();

  let tickers = null;
  let tickersError = null;
  let tickersReceivedAtUtc = null;

  try {
    tickers = requireArray(
      await requestGate('tickers'),
      'tickers'
    );

    tickersReceivedAtUtc = nowIso();
  } catch (error) {
    tickersError = String(error.message || error);
  }

  await writeGzipJson(
    path.join(OUTPUT_DIR, 'market-snapshots.json.gz'),
    {
      contractsReceivedAtUtc,
      tickersReceivedAtUtc,
      tickersError,
      contracts,
      tickers,

      note:
        'These are current snapshots and must not be used as historical data.',
    }
  );

  const activeSymbols = [
    ...new Set(
      contracts
        .filter(contract =>
          typeof contract?.name === 'string' &&
          contract.name.endsWith('_USDT') &&
          contract.status === 'trading'
        )
        .map(contract => contract.name)
    ),
  ].sort();

  if (!activeSymbols.includes('BTC_USDT')) {
    throw new Error(
      'BTC_USDT was not found among current trading contracts.'
    );
  }

  const priority = [
    'BTC_USDT',
    'ETH_USDT',
    'SSV_USDT',
  ].filter(symbol => activeSymbols.includes(symbol));

  const prioritySet = new Set(priority);

  const ordered = [
    ...priority,
    ...activeSymbols.filter(
      symbol => !prioritySet.has(symbol)
    ),
  ];

  const selected = MARKET_LIMIT > 0
    ? ordered.slice(0, MARKET_LIMIT)
    : ordered;

  const asOf =
    Math.floor(Date.now() / 1000 / HOUR) * HOUR;

  await fs.writeFile(
    path.join(OUTPUT_DIR, 'universe.json'),
    JSON.stringify({
      generatedAtUtc: nowIso(),
      asOfUtc: iso(asOf),

      allActiveUsdtCount: activeSymbols.length,
      selectedCount: selected.length,
      marketLimit: MARKET_LIMIT,

      symbols: selected.map(symbol => ({
        symbol,
        fileName: fileNameForSymbol(symbol),
      })),

      note:
        'Only contracts returned as trading now. Historical delisted contracts are not covered.',
    }, null, 2),
    'utf8'
  );

  console.log('[COLLECT START]', JSON.stringify({
    runId,
    asOfUtc: iso(asOf),
    lookbackDays: LOOKBACK_DAYS,
    activeSymbols: activeSymbols.length,
    selectedSymbols: selected.length,
    captureSnapshots: CAPTURE_SNAPSHOTS,
  }));

  // BTC باید ابتدا جمع‌آوری شود تا هم‌پوشانی
  // زمانی هر ارز با آن قابل محاسبه باشد.
  const btc = await collectMarket(
    'BTC_USDT',
    asOf,
    null,
    true
  );

  if (btc.times) {
    btc.summary.totals.btcOverlapHours =
      btc.times.size;
  }

  await appendProgress(btc.summary);

  if (!btc.times || btc.times.size === 0) {
    throw new Error(
      'No usable BTC hourly data; stopping collection.'
    );
  }

  const remaining = selected.filter(
    symbol => symbol !== 'BTC_USDT'
  );

  let completed = 0;

  const marketResults = await mapPool(
    remaining.map(symbol => ({ symbol })),
    CONCURRENCY,
    async item => {
      try {
        const result = await collectMarket(
          item.symbol,
          asOf,
          btc.times,
          false
        );

        await appendProgress(result.summary);

        return result.summary;
      } catch (error) {
        const failure = {
          symbol: item.symbol,
          priceStatus: 'WORKER_ERROR',
          error: String(error.message || error),
        };

        try {
          await appendProgress(failure);
        } catch {
          // خطا در نتیجه نهایی نیز ثبت می‌شود.
        }

        return failure;
      } finally {
        completed++;

        if (
          completed % 25 === 0 ||
          completed === remaining.length
        ) {
          console.log(
            '[COLLECT PROGRESS]',
            completed + '/' + remaining.length
          );
        }
      }
    }
  );

  const normalizedResults = marketResults.map(
    (result, index) => {
      if (result?.__error) {
        return {
          symbol: remaining[index],
          priceStatus: 'WORKER_ERROR',
          error: result.__error,
        };
      }

      return result;
    }
  );

  const results = [
    btc.summary,
    ...normalizedResults,
  ];

  const marketErrors = results.filter(
    item => item.priceStatus === 'WORKER_ERROR'
  );

  const withTotals = results.filter(
    item => item.totals
  );

  const sum = key =>
    withTotals.reduce(
      (total, item) =>
        total + (item.totals[key] ?? 0),
      0
    );

  const extraErrors = {};

  for (const source of EXTRA_SOURCES) {
    extraErrors[source.name] = withTotals.filter(
      item =>
        item.extraSummary?.[source.name] ===
        'REQUEST_ERROR'
    ).length;
  }

  const summary = {
    runId,
    asOfUtc: iso(asOf),
    lookbackDays: LOOKBACK_DAYS,

    activeUsdtContracts: activeSymbols.length,
    selectedContracts: selected.length,
    unselectedContracts:
      activeSymbols.length - selected.length,

    completedMarketFiles: withTotals.length,
    workerErrors: marketErrors.length,

    expectedHours: sum('expectedHours'),
    usableHours: sum('usableHours'),
    missingHours: sum('missingHours'),
    uncheckedHours: sum('uncheckedHours'),

    priceRequestErrors:
      sum('priceRequestErrors'),

    zeroContractsVolumeHours:
      sum('zeroContractsVolume'),

    missingContractsVolumeHours:
      sum('missingContractsVolume'),

    btcUsableHours: btc.times.size,
    btcPriceStatus: btc.summary.priceStatus,

    extraRequestErrors: extraErrors,

    durationSeconds: Math.round(
      (Date.now() - startedAt) / 1000
    ),

    note:
      'Missing hours can include periods before listing; cause is not determined.',
  };

  const report = {
    reportType: 'GATE_FUTURES_COLLECTION_REPORT',
    version: '1.0',
    generatedAtUtc: nowIso(),

    scope: {
      exchange: 'Gate.io',
      market: 'USDT futures contracts',
      timeframe: '1h',

      contractUniverse:
        'Contracts returned as trading at collection time.',

      lookbackDays: LOOKBACK_DAYS,

      historicalFunding:
        'RAW_SAMPLE_ONLY_NOT_VALIDATED',

      historicalOpenInterest:
        'NOT_VALIDATED',

      historicalOrderBook:
        'NOT_COLLECTED',

      historicalLiquidations:
        'NOT_COLLECTED',
    },

    summary,
    results,
  };

  await fs.writeFile(
    path.join(OUTPUT_DIR, 'report.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );

  console.log(
    '[COLLECT SUMMARY]',
    JSON.stringify(summary)
  );

  for (const item of results.filter(
    result =>
      result.priceStatus !==
      'COMPLETE_PRICE_CHECK'
  ).slice(0, 20)) {
    console.log(
      '[COLLECT ISSUE]',
      JSON.stringify(item)
    );
  }

  console.log('[COLLECT OUTPUT]', OUTPUT_DIR);

  if (marketErrors.length > 0) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(
    '[COLLECT FATAL]',
    error?.stack ?? error
  );

  process.exitCode = 1;
});
