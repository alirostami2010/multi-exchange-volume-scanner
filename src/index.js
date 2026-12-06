/**
 * src/index.js
 *
 * Central coordinator for the structural scanner.
 *
 * Execution flow:
 * 1. Analyze BTC market structure
 * 2. Update active signal lifecycle
 * 3. Dispatch scheduled status messages
 * 4. Generate and save the daily report
 * 5. Scan the market for new structural setups
 * 6. Register and broadcast new signals
 * 7. Export the persistent web dashboard payload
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
    fs.mkdirSync(dir, { recursive: true });
  }
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tempPath = `${filePath}.tmp`;

  fs.writeFileSync(
    tempPath,
    JSON.stringify(value, null, 2),
    'utf8'
  );

  fs.renameSync(tempPath, filePath);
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
    return new Intl.DateTimeFormat('fa-IR', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

async function run() {
  const runTimestamp = new Date().toISOString();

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

  const btcRegime = await getBtcRegime();

  const commanderInfo =
    btcRegime?.commander ?? null;

  const activeTrapName =
    commanderInfo?.activeTrap?.detected
      ? commanderInfo.activeTrap.trapName
      : btcRegime?.activeTrap ?? 'NO_ACTIVE_TRAP';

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
    `>>> Directional permissions -> Long: ${btcRegime?.safeForLong ?? 'UNKNOWN'} | Short: ${btcRegime?.safeForShort ?? 'UNKNOWN'}`
  );

  console.log(
    '\n[2/7] Tracking active positions and lifecycle events...'
  );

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
    '\n[4/7] Generating persistent daily performance report...'
  );

  const dailyReport =
    await tracker.maybeGenerateDailyReport();

  if (dailyReport) {
    console.log(
      `>>> Daily report date: ${dailyReport.date}`
    );
    console.log(
      `>>> Issued: ${dailyReport.issued} | Entered: ${dailyReport.entered} | Closed: ${dailyReport.closed}`
    );
    console.log(
      `>>> Wins: ${dailyReport.wins} | Losses: ${dailyReport.losses} | Net: ${dailyReport.netPnlR}R`
    );

    try {
      await telegram.sendDailyReport(
        dailyReport
      );
    } catch (error) {
      console.error(
        'Failed to send daily report via Telegram:',
        error.message
      );
    }
  } else {
    console.log(
      '>>> Daily report was not generated.'
    );
  }

  console.log(
    '\n[5/7] Scanning the market for adaptive structural setups...'
  );

  const scanReport =
    await scanMarket(btcRegime);

  console.log(
    `>>> Scan completed in ${scanReport.executionDurationMs ?? scanReport.durationMs ?? 0}ms.`
  );
  console.log(
    `>>> Candidate setups found: ${scanReport.signalsCount ?? scanReport.signals?.length ?? 0}`
  );

  console.log(
    '\n[6/7] Registering new signals and preserving the BTC context...'
  );

  const registered =
    tracker.registerSignals(
      scanReport.signals,
      btcRegime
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
    `>>> Successfully registered and broadcasted: ${registered.length} new signals`
  );

  console.log(
    '\n[7/7] Generating persistent web dashboard payload...'
  );

  const webData = tracker.getWebExport();

  const exportData = {
    ...scanReport,
    ...webData,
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
    generatedAt: runTimestamp,
    generatedAtPersian:
      formatPersianDateTime(runTimestamp),
    updatedAt:
      webData.updatedAt ??
      runTimestamp,
    updatedAtPersian:
      webData.updatedAtPersian ??
      formatPersianDateTime(runTimestamp)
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
