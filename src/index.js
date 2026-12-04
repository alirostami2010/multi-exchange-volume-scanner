/**
 * index.js
 * 
 * هماهنگ‌کننده مرکزی سامانه Whale Reader & Structural Execution Engine
 * اجرای چرخه تحلیل BTC، آپدیت سیگنال‌ها، اسکن تله‌های بازارگردان، ارسال تلگرام و خروجی وب
 */

import fs from 'node:fs';
import path from 'node:path';
import { scanMarket, getBtcRegime } from './scanner/marketScanner.js';
import { SignalTracker } from './tracking/signalTracker.js';
import { TelegramService } from './services/telegram.js';

const LATEST_SCAN_FILE = path.resolve('data/latest-scan.json');

/**
 * ایجاد دایرکتوری در صورت عدم وجود
 */
function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

async function run() {
  const runTimestamp = new Date().toISOString();
  console.log(`\n======================================================`);
  console.log(`[${runTimestamp}] 🐋 Launching Whale Reader Engine...`);
  console.log(`======================================================`);

  const telegram = new TelegramService();
  const tracker = new SignalTracker();

  // ۱. ارزیابی عمیق نهنگ و وضعیت بیت‌کوین (BTC Commander)
  console.log('\n[1/7] Analyzing Bitcoin Market Structure & Institutional Intent...');
  const btcRegime = await getBtcRegime();
  
  const commanderInfo = btcRegime.commander;
  const activeTrapName = commanderInfo?.activeTrap?.detected ? commanderInfo.activeTrap.trapName : 'NO_ACTIVE_TRAP';
  const fuel = commanderInfo?.fuelDirection || 'UNKNOWN';

  console.log(`>>> BTC Price: $${btcRegime.price} | Regime: ${btcRegime.trend} | 6h Chg: ${btcRegime.change6h}%`);
  console.log(`>>> Market Maker Fuel: ${fuel} | Active Trap: ${activeTrapName}`);
  console.log(`>>> Filter Permissions -> Safe for LONG: ${btcRegime.safeForLong} | Safe for SHORT: ${btcRegime.safeForShort}`);

  // ۲. آپدیت لایو سیگنال‌ها (سربه‌سر، تریلینگ رانر، محاسبه پرواز، بستن تارگت‌ها)
  console.log('\n[2/7] Tracking Active Positions (BE, Runner Trailing, Missed Runs)...');
  const liveUpdates = await tracker.updateLiveSignals(btcRegime);
  for (const update of liveUpdates) {
    try {
      await telegram.sendTrackerUpdateAlert(update);
    } catch (err) {
      console.error(`Telegram alert error for ${update.symbol}:`, err.message);
    }
  }
  console.log(`>>> Live updates processed and alerts dispatched: ${liveUpdates.length}`);

  // ۳. پیام‌های وضعیت زمان‌بندی‌شده (هر ۱۵ دقیقه برای آگاهی از مسیر ترید)
  console.log('\n[3/7] Consuming 15-Minute Periodic Radar Status Messages...');
  const statusMessages = tracker.consumeStatusMessages();
  for (const snap of statusMessages) {
    try {
      await telegram.sendSignalStatusAlert(snap);
    } catch (err) {
      console.error(`Status message dispatch error for ${snap.symbol}:`, err.message);
    }
  }
  console.log(`>>> Scheduled radar status reports sent: ${statusMessages.length}`);

  // ۴. گزارش روزانه عملکرد (شامل تحلیل همبستگی سودها با رژیم بیت‌کوین)
  console.log('\n[4/7] Checking Daily Performance Report Schedule...');
  const dailyReport = tracker.maybeGenerateDailyReport();
  if (dailyReport) {
    console.log('>>> 24h cycle reached. Sending Institutional Performance Diagnostic Report...');
    try {
      await telegram.sendDailyReport(dailyReport);
    } catch (err) {
      console.error('Failed to send daily report via Telegram:', err.message);
    }
  } else {
    console.log('>>> Daily report not due yet.');
  }

  // ۵. اسکن بازار برای یافتن ارزهایی که نهنگ در حال جمع‌آوری/توزیع آنهاست
  console.log('\n[5/7] Scanning Liquid Altcoins for Whale Footprints & Traps...');
  const scanReport = await scanMarket(btcRegime);
  console.log(`>>> Scan finished in ${scanReport.executionDurationMs}ms. Candidate setups found: ${scanReport.signalsCount}`);

  // ۶. ثبت سیگنال‌های جدید و ذخیره اثرانگشت وضعیت بیت‌کوین در لحظه صدور
  console.log('\n[6/7] Registering New High-Conviction Institutional Signals...');
  const registered = tracker.registerSignals(scanReport.signals, btcRegime);
  
  for (const sig of registered) {
    try {
      await telegram.sendNewSignalAlert(sig, btcRegime);
    } catch (err) {
      console.error(`Failed to send new signal alert for ${sig.symbol}:`, err.message);
    }
  }

  if (registered.length > 0) {
    try {
      await telegram.sendScanSummary(scanReport);
    } catch (err) {
      console.error('Failed to send scan summary to Telegram:', err.message);
    }
  }
  console.log(`>>> Successfully registered and broadcasted: ${registered.length} new signals`);

  // ۷. خروجی کامل و پایدار وب‌سایت (داشبورد گیت‌هاب پیجز)
  console.log('\n[7/7] Generating Web Dashboard Payload & Saving State...');
  const webData = tracker.getWebExport();
  
  const exportData = {
    ...scanReport,
    ...webData,
    btcCommander: commanderInfo ? {
      phase: commanderInfo.phase,
      fuelDirection: commanderInfo.fuelDirection,
      structuralInvalidation: commanderInfo.structuralInvalidation,
      activeTrap: commanderInfo.activeTrap,
      restingLiquidity: commanderInfo.restingLiquidity
    } : null,
    generatedAt: runTimestamp
  };

  ensureDir(LATEST_SCAN_FILE);
  fs.writeFileSync(LATEST_SCAN_FILE, JSON.stringify(exportData, null, 2), 'utf8');

  const totalClosed = webData.totals.wins + webData.totals.losses + webData.totals.neutral;
  console.log(`>>> State exported to ${LATEST_SCAN_FILE}`);
  console.log(`>>> Active Signals Retained: ${webData.activeSignals.length} | Total Closed Trades: ${totalClosed}`);
  console.log(`======================================================`);
  console.log(`[${new Date().toISOString()}] Whale Reader Cycle Completed Successfully.`);
  console.log(`======================================================\n`);
}

run().catch(err => {
  console.error('\n🚨 FATAL CRITICAL ENGINE ERROR:', err);
  process.exit(1);
});
