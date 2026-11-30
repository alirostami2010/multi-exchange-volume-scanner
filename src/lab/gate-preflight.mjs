import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

import {
  requestGate,
  normalizeCandle,
  requireArray,
  mapPool,
} from '../services/gate.js';

const HOUR = 3600;
const DAY = 24 * HOUR;

const WINDOW_HOURS = 24;
const PROBE_AGES_DAYS = [0, 7, 30, 90, 180, 365, 730];

const OUTPUT = path.resolve(
  process.cwd(),
  'data',
  'lab',
  'preflight.json'
);

function iso(seconds) {
  return new Date(seconds * 1000).toISOString();
}

/**
 * بررسی کیفیت کندل‌ها در بازه [from, toExclusive).
 * هیچ کندل گمشده‌ای ساخته یا با صفر جایگزین نمی‌شود.
 */
function inspectWindow(rawRows, from, toExclusive) {
  const rows = requireArray(rawRows, 'candlesticks');
  const byTime = new Map();
  const conflictingTimes = new Set();

  let malformedRows = 0;
  let misalignedRows = 0;
  let outsideWindowRows = 0;
  let duplicateRows = 0;

  for (const row of rows) {
    const candle = normalizeCandle(row);

    if (!candle) {
      malformedRows++;
      continue;
    }

    if (
      !Number.isInteger(candle.time) ||
      candle.time % HOUR !== 0
    ) {
      misalignedRows++;
      continue;
    }

    if (candle.time < from || candle.time >= toExclusive) {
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

    const previous = byTime.get(candle.time);

    if (previous) {
      duplicateRows++;

      if (previous.signature !== signature) {
        conflictingTimes.add(candle.time);
      }

      continue;
    }

    byTime.set(candle.time, { candle, signature });
  }

  const usableTimestamps = [];
  const missingTimestamps = [];

  let missingVolumeHours = 0;
  let negativeVolumeHours = 0;
  let missingTurnoverHours = 0;
  let negativeTurnoverHours = 0;

  for (let time = from; time < toExclusive; time += HOUR) {
    const item = byTime.get(time);

    if (!item || conflictingTimes.has(time)) {
      missingTimestamps.push(time);
      continue;
    }

    usableTimestamps.push(time);
    const candle = item.candle;

    if (candle.volumeContracts == null) {
      missingVolumeHours++;
    } else if (candle.volumeContracts < 0) {
      negativeVolumeHours++;
    }

    if (candle.quoteTurnover == null) {
      missingTurnoverHours++;
    } else if (candle.quoteTurnover < 0) {
      negativeTurnoverHours++;
    }
  }

  const expectedHours = (toExclusive - from) / HOUR;

  const priceComplete =
    missingTimestamps.length === 0 &&
    malformedRows === 0 &&
    misalignedRows === 0 &&
    conflictingTimes.size === 0;

  return {
    rawRows: rows.length,
    expectedHours,
    usableHours: usableTimestamps.length,
    missingHours: missingTimestamps.length,

    priceStatus: priceComplete ? 'COMPLETE' : 'INCOMPLETE',

    malformedRows,
    misalignedRows,
    outsideWindowRows,
    duplicateRows,
    conflictingHours: conflictingTimes.size,

    missingVolumeHours,
    negativeVolumeHours,
    missingTurnoverHours,
    negativeTurnoverHours,

    firstMissingUtc: missingTimestamps.slice(0, 5).map(iso),
    usableTimestamps,
  };
}

/**
 * تست محدود منطق کنترل کیفیت با داده ساختگی.
 * این تست سوددهی استراتژی را ارزیابی نمی‌کند.
 */
function selfTest() {
  const from = Math.floor(1700000000 / HOUR) * HOUR;
  const toExclusive = from + 24 * HOUR;

  const rows = Array.from({ length: 24 }, (_, index) => ({
    t: from + index * HOUR,
    o: '100',
    h: '101',
    l: '99',
    c: '100',
    v: '1',
    sum: '100',
  }));

  const good = inspectWindow(rows, from, toExclusive);

  assert.equal(good.usableHours, 24);
  assert.equal(good.missingHours, 0);
  assert.equal(good.priceStatus, 'COMPLETE');

  const conflictingCopy = {
    ...rows[1],
    h: '102',
  };

  const bad = inspectWindow(
    [...rows.slice(1), conflictingCopy],
    from,
    toExclusive
  );

  assert.equal(bad.conflictingHours, 1);
  assert.equal(bad.missingHours, 2);
  assert.equal(bad.usableHours, 22);

  console.log('[LAB SELF TEST] OK');
}

async function probeWindow(task) {
  const startedAt = Date.now();

  try {
    const raw = await requestGate('candlesticks', {
      contract: task.symbol,
      interval: '1h',
      from: task.from,
      to: task.toExclusive - 1,
    });

    const quality = inspectWindow(
      raw,
      task.from,
      task.toExclusive
    );

    return {
      symbol: task.symbol,
      daysAgo: task.daysAgo,
      fromUtc: iso(task.from),
      toUtcExclusive: iso(task.toExclusive),
      fetchedAtUtc: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      ok: true,
      quality,
      overlapWithBtcHours: null,
    };
  } catch (error) {
    return {
      symbol: task.symbol,
      daysAgo: task.daysAgo,
      fromUtc: iso(task.from),
      toUtcExclusive: iso(task.toExclusive),
      fetchedAtUtc: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      ok: false,
      error: String(error.message || error),
      quality: null,
      overlapWithBtcHours: null,
    };
  }
}

async function main() {
  selfTest();

  const contracts = requireArray(
    await requestGate('contracts'),
    'contracts'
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

  if (activeSymbols.length === 0) {
    throw new Error(
      'No active USDT contracts found; inspect API response.'
    );
  }

  const activeSet = new Set(activeSymbols);
  const lastIndex = activeSymbols.length - 1;

  const sampleSymbols = [
    ...new Set([
      'BTC_USDT',

      ...['ETH_USDT', 'SSV_USDT'].filter(
        symbol => activeSet.has(symbol)
      ),

      activeSymbols[0],
      activeSymbols[Math.floor(lastIndex * 0.25)],
      activeSymbols[Math.floor(lastIndex * 0.50)],
      activeSymbols[Math.floor(lastIndex * 0.75)],
      activeSymbols[lastIndex],
    ]),
  ].filter(Boolean);

  // آخرین مرز ساعت کامل در زمان شروع بررسی، بر حسب UTC.
  const asOf = Math.floor(Date.now() / 1000 / HOUR) * HOUR;

  const tasks = [];

  for (const symbol of sampleSymbols) {
    for (const daysAgo of PROBE_AGES_DAYS) {
      const toExclusive = asOf - daysAgo * DAY;
      const from = toExclusive - WINDOW_HOURS * HOUR;

      tasks.push({
        symbol,
        daysAgo,
        from,
        toExclusive,
      });
    }
  }

  const poolResults = await mapPool(tasks, 2, probeWindow);

  const results = poolResults.map((item, index) => {
    if (item?.__error) {
      return {
        symbol: tasks[index].symbol,
        daysAgo: tasks[index].daysAgo,
        ok: false,
        error: item.__error,
        quality: null,
        overlapWithBtcHours: null,
      };
    }

    return item;
  });

  const btcByAge = new Map(
    results
      .filter(item => item.ok && item.symbol === 'BTC_USDT')
      .map(item => [item.daysAgo, item])
  );

  for (const item of results) {
    const btc = btcByAge.get(item.daysAgo);

    if (!item.ok || !btc?.ok) {
      item.overlapWithBtcHours = null;
      continue;
    }

    const btcTimes = new Set(btc.quality.usableTimestamps);

    item.overlapWithBtcHours =
      item.quality.usableTimestamps.filter(
        time => btcTimes.has(time)
      ).length;
  }

  const summary = {
    contractRecordsReturned: contracts.length,
    activeUsdtContracts: activeSymbols.length,
    sampledSymbols: sampleSymbols.length,
    requestedWindows: tasks.length,

    requestErrors: results.filter(item => !item.ok).length,

    completePriceWindows: results.filter(
      item => item.ok && item.quality.priceStatus === 'COMPLETE'
    ).length,

    incompletePriceWindows: results.filter(
      item => item.ok && item.quality.priceStatus === 'INCOMPLETE'
    ).length,

    btcListedAsActive: activeSet.has('BTC_USDT'),
  };

  const report = {
    reportType: 'GATE_FUTURES_DATA_PREFLIGHT',
    version: '1.0',
    generatedAtUtc: new Date().toISOString(),
    asOfUtc: iso(asOf),

    scope: {
      market: 'Gate USDT futures',
      timeframe: '1h',
      windowHours: WINDOW_HOURS,
      probeAgesDays: PROBE_AGES_DAYS,

      note:
        'Only sample windows are checked. This is not a full historical study.',
    },

    universe: {
      activeSymbols,
      note:
        'Current trading contracts only; delisted historical markets are not established.',
    },

    dataSources: {
      contracts: 'CHECKED',
      hourlyCandles: 'SAMPLED',
      historicalFunding: 'NOT_CHECKED',
      historicalOpenInterest: 'NOT_CHECKED',
      historicalLiquidations: 'NOT_CHECKED',
      historicalOrderBook: 'NOT_CHECKED',
      historicalTrades: 'NOT_CHECKED',
    },

    summary,
    results,
  };

  await fs.mkdir(path.dirname(OUTPUT), { recursive: true });
  await fs.writeFile(
    OUTPUT,
    JSON.stringify(report, null, 2),
    'utf8'
  );

  console.log('[LAB SUMMARY]', JSON.stringify(summary));

  for (const item of results) {
    const line = item.ok
      ? {
          symbol: item.symbol,
          daysAgo: item.daysAgo,
          status: item.quality.priceStatus,
          usableHours: item.quality.usableHours,
          expectedHours: item.quality.expectedHours,
          missingHours: item.quality.missingHours,
          conflictingHours: item.quality.conflictingHours,
          missingVolumeHours: item.quality.missingVolumeHours,
          overlapWithBtcHours: item.overlapWithBtcHours,
        }
      : {
          symbol: item.symbol,
          daysAgo: item.daysAgo,
          status: 'REQUEST_ERROR',
          error: item.error,
        };

    console.log('[LAB SAMPLE]', JSON.stringify(line));
  }

  console.log('[LAB OUTPUT]', OUTPUT);
}

main().catch(error => {
  console.error('[LAB FATAL]', error?.stack ?? error);
  process.exitCode = 1;
});
