import fs from 'node:fs';
import path from 'node:path';
import { scanMarket, getBtcRegime } from './scanner/marketScanner.js';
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

  // ۱. رژیم بیت‌کوین (یک‌بار در ابتدای چرخه محاسبه می‌شود)
  const btcRegime = await getBtcRegime();
  console.log(`BTC regime: ${btcRegime.trend} | change6h: ${btcRegime.change6h}% | safeForLong: ${btcRegime.safeForLong} | safeForShort: ${btcRegime.safeForShort}`);

  // ۲. آپدیت لایو پوزیشن‌ها: ریسک‌صفر، رانر، پرواز، بستن سیگنال‌ها
  console.log('Checking active trades (risk-free BE, runner trailing, missed-run tracking)...');
  const liveUpdates = await tracker.updateLiveSignals(btcRegime);
  for (const update of liveUpdates) {
    await telegram.sendTrackerUpdateAlert(update);
  }
  console.log(`Live updates sent: ${liveUpdates.length}`);

  // ۳. پیام‌های وضعیت زمان‌بندی‌شده (هر ۱۵ دقیقه برای هر سیگنال باز)
  const statusMessages = tracker.consumeStatusMessages();
  for (const snap of statusMessages) {
    await telegram.sendSignalStatusAlert(snap);
  }
  console.log(`Scheduled status alerts sent: ${statusMessages.length}`);

  // ۴. گزارش روزانه (یک‌بار در شبانه‌روز، شامل تحلیل نفوذ BTC)
  const dailyReport = tracker.maybeGenerateDailyReport();
  if (dailyReport) {
    console.log('Sending daily performance report...');
    await telegram.sendDailyReport(dailyReport);
  }

  // ۵. اسکن بازار برای یافتن ستاپ‌های جدید
  console.log('Scanning market for manipulation-cleared setups...');
  const scanReport = await scanMarket(btcRegime);

  // ۶. ثبت سیگنال‌های جدید (با ذخیره شرایط BTC لحظه صدور)
  const registered = tracker.registerSignals(scanReport.signals, btcRegime);
  for (const sig of registered) {
    await telegram.sendNewSignalAlert(sig, btcRegime);
  }

  if (registered.length > 0) {
    await telegram.sendScanSummary(scanReport);
  }
  console.log(`New signals registered: ${registered.length}`);

  // ۷. خروجی کامل وب: لیست فعال ماندگار + بسته‌شده‌ها + نمودار روزانه
  const webData = tracker.getWebExport();
  const exportData = {
    ...scanReport,
    ...webData
  };

  ensureDir(LATEST_SCAN_FILE);
  fs.writeFileSync(LATEST_SCAN_FILE, JSON.stringify(exportData, null, 2), 'utf8');

  console.log(`[${new Date().toISOString()}] Scan completed. Signals: ${scanReport.signalsCount} | Active: ${webData.activeSignals.length} | Closed total: ${webData.totals.wins + webData.totals.losses + webData.totals.neutral}`);
}

run().catch(err => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
