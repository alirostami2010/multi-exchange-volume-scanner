import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

import {
  requestGate,
  normalizeCandle,
  requireArray,
} from '../services/gate.js';

const HOUR = 3600;
const DAY = 24 * HOUR;

const SYMBOLS = ['BTC_USDT', 'SSV_USDT'];
const AGES_DAYS = [0, 365];
const WINDOW_HOURS = [24, 168, 480, 1000];

const OUTPUT = path.resolve(
  process.cwd(),
  'data',
  'lab',
  'window-capacity.json'
);

const iso = seconds =>
  new Date(seconds * 1000).toISOString();

function inspectWindow(raw, from, toExclusive) {
  const rows = requireArray(raw, 'candlesticks');
  const byTime = new Map();
  const conflicts = new Set();

  let invalidRows = 0;
  let misalignedRows = 0;
  let outsideRows = 0;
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
      outsideRows++;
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
        conflicts.add(candle.time);
      }

      continue;
    }

    byTime.set(candle.time, { candle, signature });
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

  const expectedHours = (toExclusive - from) / HOUR;

  const completePrice =
    missing.length === 0 &&
    invalidRows === 0 &&
    misalignedRows === 0 &&
    conflicts.size === 0;

  let volumeQuality = null;

  if (usable.length > 0) {
    volumeQuality = {
      checkedHours: usable.length,

      missingContractsVolume: usable.filter(
        c => c.volumeContracts == null
      ).length,

      negativeContractsVolume: usable.filter(
        c => c.volumeContracts != null &&
          c.volumeContracts < 0
      ).length,

      zeroContractsVolume: usable.filter(
        c => c.volumeContracts === 0
      ).length,

      missingQuoteTurnover: usable.filter(
        c => c.quoteTurnover == null
      ).length,

      negativeQuoteTurnover: usable.filter(
        c => c.quoteTurnover != null &&
          c.quoteTurnover < 0
      ).length,

      zeroQuoteTurnover: usable.filter(
        c => c.quoteTurnover === 0
      ).length,
    };
  }

  return {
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
    outsideRows,
    duplicateRows,
    conflictingHours: conflicts.size,

    firstMissingUtc: missing.slice(0, 5).map(iso),
    volumeQuality,
  };
}

function selfTest() {
  const from =
    Math.floor(1700000000 / HOUR) * HOUR;

  const toExclusive = from + 24 * HOUR;

  const rows = Array.from(
    { length: 24 },
    (_, index) => ({
      t: from + index * HOUR,
      o: '100',
      h: '101',
      l: '99',
      c: '100',
      v: '1',
      sum: '100',
    })
  );

  const complete = inspectWindow(
    rows,
    from,
    toExclusive
  );

  assert.equal(complete.usableHours, 24);
  assert.equal(complete.missingHours, 0);
  assert.equal(
    complete.status,
    'COMPLETE_PRICE_CHECK'
  );

  const conflictingDuplicate = {
    ...rows[1],
    h: '102',
  };

  const incomplete = inspectWindow(
    [...rows.slice(1), conflictingDuplicate],
    from,
    toExclusive
  );

  assert.equal(incomplete.conflictingHours, 1);
  assert.equal(incomplete.missingHours, 2);

  console.log('[WINDOW SELF TEST] OK');
}

async function checkOne(symbol, daysAgo, hours, asOf) {
  const toExclusive = asOf - daysAgo * DAY;
  const from = toExclusive - hours * HOUR;
  const startedAt = Date.now();

  try {
    const raw = await requestGate('candlesticks', {
      contract: symbol,
      interval: '1h',
      from,
      to: toExclusive - 1,
    });

    return {
      symbol,
      daysAgo,
      requestedHours: hours,
      fromUtc: iso(from),
      toUtcExclusive: iso(toExclusive),
      durationMs: Date.now() - startedAt,
      quality: inspectWindow(raw, from, toExclusive),
      error: null,
    };
  } catch (error) {
    return {
      symbol,
      daysAgo,
      requestedHours: hours,
      fromUtc: iso(from),
      toUtcExclusive: iso(toExclusive),
      durationMs: Date.now() - startedAt,
      quality: null,
      error: String(error.message || error),
    };
  }
}

async function main() {
  selfTest();

  // مرز آخرین ساعت کامل، با زمان UTC.
  const asOf =
    Math.floor(Date.now() / 1000 / HOUR) * HOUR;

  const results = [];

  for (const symbol of SYMBOLS) {
    for (const daysAgo of AGES_DAYS) {
      for (const hours of WINDOW_HOURS) {
        const result = await checkOne(
          symbol,
          daysAgo,
          hours,
          asOf
        );

        results.push(result);

        console.log(
          '[WINDOW CHECK]',
          JSON.stringify(result)
        );
      }
    }
  }

  const btcCompleteSizes = WINDOW_HOURS.filter(hours =>
    AGES_DAYS.every(daysAgo =>
      results.some(result =>
        result.symbol === 'BTC_USDT' &&
        result.daysAgo === daysAgo &&
        result.requestedHours === hours &&
        result.quality?.status === 'COMPLETE_PRICE_CHECK'
      )
    )
  );

  const allSamplesCompleteSizes =
    WINDOW_HOURS.filter(hours =>
      SYMBOLS.every(symbol =>
        AGES_DAYS.every(daysAgo =>
          results.some(result =>
            result.symbol === symbol &&
            result.daysAgo === daysAgo &&
            result.requestedHours === hours &&
            result.quality?.status ===
              'COMPLETE_PRICE_CHECK'
          )
        )
      )
    );

  const summary = {
    totalWindows: results.length,

    requestErrors: results.filter(
      result => result.error != null
    ).length,

    completePriceWindows: results.filter(
      result =>
        result.quality?.status === 'COMPLETE_PRICE_CHECK'
    ).length,

    incompleteOrEmptyWindows: results.filter(
      result =>
        result.quality != null &&
        result.quality.status !== 'COMPLETE_PRICE_CHECK'
    ).length,

    btcCompleteSizes,
    allSamplesCompleteSizes,

    note:
      'Complete only means these sampled price windows passed the checks; it does not prove full historical coverage.',
  };

  const report = {
    reportType: 'GATE_1H_WINDOW_CAPACITY_CHECK',
    version: '1.0',
    generatedAtUtc: new Date().toISOString(),
    asOfUtc: iso(asOf),
    symbols: SYMBOLS,
    agesDays: AGES_DAYS,
    windowHours: WINDOW_HOURS,
    summary,
    results,
  };

  await fs.mkdir(
    path.dirname(OUTPUT),
    { recursive: true }
  );

  await fs.writeFile(
    OUTPUT,
    JSON.stringify(report, null, 2),
    'utf8'
  );

  console.log(
    '[WINDOW SUMMARY]',
    JSON.stringify(summary)
  );

  console.log('[WINDOW OUTPUT]', OUTPUT);

  const btcRecent = results.find(result =>
    result.symbol === 'BTC_USDT' &&
    result.daysAgo === 0 &&
    result.requestedHours === 24
  );

  if (
    btcRecent?.quality?.status !==
    'COMPLETE_PRICE_CHECK'
  ) {
    console.error(
      '[WINDOW FATAL] Recent BTC sample did not pass.'
    );
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(
    '[WINDOW FATAL]',
    error?.stack ?? error
  );
  process.exitCode = 1;
});
