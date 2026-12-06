/**
 * src/index.js
 *
 * Central coordinator for the structural scanner.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  scanMarket,
  getBtcRegime
} from './scanner/marketScanner.js';

import { SignalTracker } from './tracking/signalTracker.js';

import { TelegramService } from './services/telegram.js';

const LATEST_SCAN_FILE = path.resolve(
  'data/latest-scan.json'
);

function ensureDir(filePath) {
  const dir = path.dirname(filePath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, {
      recursive: true
    });
  }
}

function atomicWriteJson(
  filePath,
  value
) {
  const dir = path.dirname(filePath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, {
      recursive: true
    });
  }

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

function formatPersianDateTime(value) {
  if (!value) {
    return 'نامشخص';
  }

  const date = new Date(value);

  if (!Number.isFinite(date.getTime())) {
    return 'نامشخص';
  }

  try {
    return new Intl.DateTimeFormat(
      'fa-IR',
      {
        timeZone: 'Asia/Tehran',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }
    ).format(date);
  } catch {
    return date.toISOString();
  }
}

function getEngineVersion(scanReport) {
  return (
    scanReport?.engineVersion ??
    'STRUCTURAL_V6'
  );
}

function getDirectionPermission(value) {
  if (value === true) {
    return 'ALLOWED';
  }

  if (value === false) {
    return 'BLOCKED';
  }

  return 'UNKNOWN';
}

async function run() {
  const runTimestamp =
    new Date().toISOString();

  console.log(
    '\n======================================================'
  );
  console.log(
    `[${runTimestamp}] Launching Structural Scanner Engine...`
  );
  console.log(
    '======================================================'
  );

  const telegram = new TelegramService();
  const tracker = new SignalTracker();

  console.log(
    '\n[1/7] Analyzing Bitcoin market structure...'
  );

  const btcRegime =
    await getBtcRegime();

  const commanderInfo =
    btcRegime?.commander ?? null;

  const activeTrapName =
    commanderInfo?.activeTrap?.detected
      ? commanderInfo.activeTrap.trapName
      : btcRegime?.activeTrap ??
        'NO_ACTIVE_TRAP';

  const fuel =
    commanderInfo?.fuelDirection ??
    btcRegime?.fuelDirection ??
    btcRegime?.fuel ??
    'UNKNOWN';

  console.log(
    `>>> BTC Price: ${btcRegime?.price ?? '---'} | Regime: ${btcRegime?.regime ?? 'UNKNOWN'} | Trend: ${btcRegime?.trend ?? 'NEUTRAL'}`
  );
  console.log(
    `>>> Market Maker Fuel: ${fuel} | Active Trap: ${activeTrapName}`
  );
  console.log(
    `>>> Directional permissions -> Long: ${getDirectionPermission(btcRegime?.safeForLong)} | Short: ${getDirectionPermission(btcRegime?.safeForShort)}`
  );

  console.log(
    '\n[2/7] Tracking active positions and lifecycle events...'
  );

  const activeBefore =
    tracker.signals.filter(
      signal =>
        signal.status === 'ACTIVE' ||
        signal.status === 'RISK_FREE' ||
        signal.status === 'PENDING'
    ).length;

  const liveUpdates =
    await tracker.updateLiveSignals(
      btcRegime
    );

  for (const update of liveUpdates) {
    try {
      await telegram.sendTrackerUpdateAlert(
        update
      );
    } catch (error) {
      console.error(
        `Telegram tracker update error for ${update.symbol}:`,
        error.message
      );
    }
  }

  console.log(
    `>>> Active signals before scan: ${activeBefore}`
  );
  console.log(
    `>>> Live updates processed: ${liveUpdates.length}`
  );

  console.log(
    '\n[3/7] Dispatching scheduled signal status messages...'
  );

  const statusMessages =
    tracker.consumeStatusMessages();

  for (const snapshot of statusMessages) {
    try {
      await telegram.sendSignalStatusAlert(
        snapshot
      );
    } catch (error) {
      console.error(
        `Status message dispatch error for ${snapshot.symbol}:`,
        error.message
      );
    }
  }

  console.log(
    `>>> Scheduled status messages sent: ${statusMessages.length}`
  );

  console.log(
    '\n[4/7] Scanning the market for adaptive structural setups...'
  );

  const scanReport =
    await scanMarket(
      null,
      btcRegime
    );

  const engineVersion =
    getEngineVersion(scanReport);

  const diagnostics =
    Array.isArray(scanReport.diagnostics)
      ? scanReport.diagnostics
      : [];

  console.log(
    `>>> Scan completed in ${scanReport.executionDurationMs ?? scanReport.durationMs ?? 0}ms.`
  );
  console.log(
    `>>> Candidate setups found: ${scanReport.signalsCount ?? scanReport.signals?.length ?? 0}`
  );
  console.log(
    `>>> Engine version: ${engineVersion}`
  );
  console.log(
    `>>> Diagnostic records: ${diagnostics.length}`
  );

  const rejectionCounts = {};

  for (
    const diagnostic of diagnostics
  ) {
    const reason = diagnostic?.reason;

    if (!reason) continue;

    rejectionCounts[reason] =
      (rejectionCounts[reason] ?? 0) + 1;
  }

  const topRejections =
    Object.entries(rejectionCounts)
      .sort(
        (first, second) =>
          second[1] - first[1]
      )
      .slice(0, 10);

  console.log(
    '\n[SCANNER DIAGNOSTICS] Most common rejection reasons:'
  );

  if (!topRejections.length) {
    console.log(
      '[SCANNER DIAGNOSTICS] No rejection diagnostics available.'
    );
  } else {
    for (
      const [reason, count] of topRejections
    ) {
      console.log(
        `[SCANNER DIAGNOSTICS] ${reason}: ${count}`
      );
    }
  }

  console.log(
    '\n[5/7] Registering new signals and preserving the BTC context...'
  );

  const registered =
    tracker.registerSignals(
      scanReport.signals,
      btcRegime,
      engineVersion
    );

  const supersededSignals =
    tracker.signals.filter(
      signal =>
        signal.status === 'SUPERSEDED' &&
        signal.closedAt &&
        signal.closedAt >= runTimestamp
    );

  console.log(
    `>>> New signals registered: ${registered.length}`
  );
  console.log(
    `>>> Superseded signals: ${supersededSignals.length}`
  );

  for (const signal of registered) {
    try {
      await telegram.sendNewSignalAlert(
        signal,
        btcRegime
      );
    } catch (error) {
      console.error(
        `Failed to send new signal alert for ${signal.symbol}:`,
        error.message
      );
    }
  }

  if (registered.length > 0) {
    try {
      await telegram.sendScanSummary({
        count: registered.length,
        candidates: registered
      });
    } catch (error) {
      console.error(
        'Failed to send scan summary to Telegram:',
        error.message
      );
    }
  }

  console.log(
    '\n[6/7] Generating persistent daily performance report...'
  );

  const dailyReport =
    await tracker.maybeGenerateDailyReport(
      engineVersion
    );

  if (dailyReport) {
    console.log(
      `>>> Daily report date: ${dailyReport.date}`
    );
    console.log(
      `>>> Engine version: ${dailyReport.engineVersion}`
    );
    console.log(
      `>>> Issued: ${dailyReport.issued} | Entered: ${dailyReport.entered} | Closed: ${dailyReport.closed}`
    );
    console.log(
      `>>> Wins: ${dailyReport.wins} | Losses: ${dailyReport.losses} | Invalid: ${dailyReport.invalid} | Net: ${dailyReport.netPnlR}R`
    );

    if (
      tracker.shouldSendDailyReport(
        dailyReport
      )
    ) {
      try {
        await telegram.sendDailyReport(
          dailyReport
        );

        console.log(
          '>>> Daily report sent to Telegram.'
        );
      } catch (error) {
        console.error(
          'Failed to send daily report via Telegram:',
          error.message
        );
      }
    } else {
      console.log(
        '>>> Daily report already sent for this date and engine version.'
      );
    }
  } else {
    console.log(
      '>>> Daily report was not generated.'
    );
  }

  console.log(
    '\n[7/7] Generating persistent web dashboard payload...'
  );

  const webData =
    tracker.getWebExport();

  const exportData = {
    ...scanReport,
    ...webData,
    engineVersion,
    btcCommander: commanderInfo
      ? {
          phase:
            commanderInfo.phase ??
            btcRegime?.phase ??
            null,
          fuelDirection: fuel,
          structuralInvalidation:
            commanderInfo.structuralInvalidation ??
            null,
          activeTrap:
            commanderInfo.activeTrap ??
            btcRegime?.activeTrap ??
            null,
          restingLiquidity:
            commanderInfo.restingLiquidity ??
            null
        }
      : {
          phase:
            btcRegime?.phase ??
            null,
          fuelDirection: fuel,
          structuralInvalidation: null,
          activeTrap:
            btcRegime?.activeTrap ??
            null,
          restingLiquidity: null
        },
    btcContext: {
      regime:
        btcRegime?.regime ??
        'UNKNOWN',
      trend:
        btcRegime?.trend ??
        'NEUTRAL',
      price:
        btcRegime?.price ??
        null,
      change6h:
        btcRegime?.change6h ??
        null,
      safeForLong:
        btcRegime?.safeForLong ??
        null,
      safeForShort:
        btcRegime?.safeForShort ??
        null,
      longPermission:
        getDirectionPermission(
          btcRegime?.safeForLong
        ),
      shortPermission:
        getDirectionPermission(
          btcRegime?.safeForShort
        ),
      phase:
        btcRegime?.phase ??
        null,
      structure:
        btcRegime?.structure ??
        null,
      compression:
        btcRegime?.compression ??
        null
    },
    diagnostics,
    rejectionCounts,
    generatedAt: runTimestamp,
    generatedAtPersian:
      formatPersianDateTime(
        runTimestamp
      ),
    updatedAt:
      webData.updatedAt ??
      runTimestamp,
    updatedAtPersian:
      webData.updatedAtPersian ??
      formatPersianDateTime(
        runTimestamp
      )
  };

  ensureDir(LATEST_SCAN_FILE);

  atomicWriteJson(
    LATEST_SCAN_FILE,
    exportData
  );

  const totalClosed =
    webData.totals.closed;

  console.log(
    `>>> Dashboard payload saved to ${LATEST_SCAN_FILE}`
  );
  console.log(
    `>>> Active signals: ${webData.activeSignals.length} | Closed signals: ${totalClosed}`
  );
  console.log(
    `>>> Total R: ${webData.totals.totalR} | Win rate: ${webData.totals.winRate}%`
  );
  console.log(
    `>>> Daily reports retained: ${webData.dailyReports.length}`
  );
  console.log(
    '======================================================'
  );
  console.log(
    `[${new Date().toISOString()}] Scanner cycle completed successfully.`
  );
  console.log(
    '======================================================\n'
  );
}

run().catch(error => {
  console.error(
    '\nFATAL ENGINE ERROR:',
    error
  );

  process.exit(1);
});
