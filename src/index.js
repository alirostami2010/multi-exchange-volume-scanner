import fs from 'node:fs';
import path from 'node:path';
import { scanMarket } from './scanner/marketScanner.js';
import { SignalTracker } from './tracking/signalTracker.js';
import { TelegramService } from './services/telegram.js';

const LATEST_SCAN_FILE = path.resolve('data/latest-scan.json');

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function run() {
  console.log(`[${new Date().toISOString()}] Starting Low-Risk Structural Engine...`);

  const telegram = new TelegramService();
  const tracker = new SignalTracker();

  // ۱. آپدیت پوزیشن‌های لایو و اعمال قوانین ریسک صفر و رانر
  console.log('Checking active trades for risk-free BE and runner trailing...');
  const liveUpdates = await tracker.updateLiveSignals();
  for (const update of liveUpdates) {
    await telegram.sendTrackerUpdateAlert(update);
  }

  // ۲. اسکن بازار فیوچرز گیت برای یافتن ستاپ‌های بعد از جمع‌آوری استاپ
  console.log('Scanning market for manipulation-cleared setups...');
  const scanReport = await scanMarket();

  // ۳. ثبت سیگنال‌های جدید با ضریب اطمینان بالا
  const registered = tracker.registerSignals(scanReport.signals);
  for (const sig of registered) {
    await telegram.sendNewSignalAlert(sig, scanReport.btcRegime);
  }

  // ۴. ارسال خلاصه اسکن
  if (registered.length > 0 || scanReport.signalsCount === 0) {
    await telegram.sendScanSummary(scanReport);
  }

  // ۵. ذخیره فایل وضعیت برای فرانت‌اند داشبورد
  const exportData = {
    ...scanReport,
    activeSignals: tracker.getActiveSignals(),
    recentHistory: tracker.getRecentHistory()
  };

  ensureDir(LATEST_SCAN_FILE);
  fs.writeFileSync(LATEST_SCAN_FILE, JSON.stringify(exportData, null, 2), 'utf8');

  console.log(`[${new Date().toISOString()}] Scan completed successfully. Signals found: ${scanReport.signalsCount}`);
}

run().catch(err => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
