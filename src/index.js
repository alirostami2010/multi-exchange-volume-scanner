import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  scanGateMarkets,
  CONFIG,
  STRATEGY_VERSION,
} from './scanner/marketScanner.js';
import { saveMarketSnapshot } from './storage/marketStorage.js';
import {
  sendTelegram,
  telegramConfigured,
  signalMessage,
} from './services/telegram.js';
import {
  loadSignalState,
  saveSignalState,
  updateTrackedSignals,
  strategyKey,
  canRegister,
  createSignal,
  markDelivered,
  resultMessage,
  performanceMessages,
} from './tracking/signalTracker.js';
import {
  symbolStats,
  symbolHistoryLine,
  symbolReportMessage,
} from './tracking/symbolStats.js';

const FINAL_STATUSES = ['CLOSED', 'AMBIGUOUS', 'EXPIRED_NO_ENTRY'];
const DASHBOARD_FILE = path.resolve(process.cwd(), 'data', 'latest-scan.json');

function needsResultNotification(signal) {
  return signal.sentAt && !signal.resultNotified && FINAL_STATUSES.includes(signal.status);
}

function displayNumber(value, digits = 2) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'نامشخص';
}

/**
 * کپسول تحلیلی اختصاصی برای شکار سقف و کف ساختاری (Structural Reversal)
 */
function buildCompactCapsule(candidate) {
  const btc = candidate.btcIntel;
  const isLong = candidate.side === 'LONG';
  const zoneText = isLong ? '🟢 شکار کف (حمایت / نقدینگی)' : '🔴 شکار سقف (مقاومت / عرضه)';

  const lines = [
    `🎯 ساختار: ${zoneText}`,
    `• ستاپ: ${candidate.setup || 'واکنش بازگشتی ساختار'}`,
    `• سطح کلیدی: ${displayNumber(candidate.referenceEntry || candidate.price, 6)}`,
    `• حد ضرر محافظ: ${displayNumber(candidate.stopLoss, 6)}`,
    `• تغییر ۶ساعته BTC: ${Number.isFinite(btc?.change6hPct) ? displayNumber(btc.change6hPct) + '%' : 'نامشخص'}`,
    `• قدرت نسبی vs بیت‌کوین: ${Number.isFinite(candidate.relativeToBtc6hPct) ? (candidate.relativeToBtc6hPct > 0 ? '+' : '') + displayNumber(candidate.relativeToBtc6hPct) + '%' : 'نامشخص'}`,
    `• اعتبار ورود تا: ${candidate.validUntil?.slice(11, 16) ?? 'نامشخص'}`,
  ];

  if (candidate.riskNote) {
    lines.push(`⚠️ ${candidate.riskNote}`);
  }

  return lines.join('\n');
}

async function notifyLiveRadarUpdates(state) {
  if (!telegramConfigured()) return 0;
  let liveSent = 0;

  for (const signal of Object.values(state.signals)) {
    if (!signal.pendingLiveAlerts?.length) continue;
    const remainingAlerts = [];
    const replyId = signal.messageIds?.[0] ?? null;

    for (const alert of signal.pendingLiveAlerts) {
      try {
        const delivery = await sendTelegram(alert.text, replyId);
        if (!delivery.sent) {
          remainingAlerts.push(alert);
          continue;
        }
        liveSent++;
        signal.alertHistory ??= [];
        
        const existing = alert.time
          ? signal.alertHistory.find(entry => entry.key === alert.key && entry.time === alert.time)
          : null;

        if (existing) {
          existing.deliveredAt = delivery.confirmedAt ?? null;
        } else {
          signal.alertHistory.push({
            key: alert.key,
            text: alert.text,
            time: alert.time ?? delivery.confirmedAt ?? new Date().toISOString(),
            deliveredAt: delivery.confirmedAt ?? null,
          });
        }
      } catch (error) {
        console.error('[LIVE RADAR ERROR]', error.message);
        remainingAlerts.push(alert);
      }
    }
    signal.pendingLiveAlerts = remainingAlerts;
    await saveSignalState(state);
  }
  return liveSent;
}

async function notifyResults(state) {
  if (!telegramConfigured()) return;
  for (const signal of Object.values(state.signals)) {
    if (!needsResultNotification(signal)) continue;
    if (signal.status === 'EXPIRED_NO_ENTRY') {
      signal.resultNotified = true;
      signal.resultNotifiedAt = new Date().toISOString();
      await saveSignalState(state);
      continue;
    }

    try {
      const replyId = signal.messageIds?.[0] ?? null;
      const history = symbolHistoryLine(symbolStats(state, signal.symbol));
      const delivery = await sendTelegram(
        `${resultMessage(signal)}\n━━━━━━━━━━━━━━━━━━\n${history}`,
        replyId
      );
      if (delivery.sent) {
        signal.resultNotified = true;
        signal.resultNotifiedAt = delivery.confirmedAt;
        await saveSignalState(state);
      }
    } catch (error) {
      console.error('[RESULT TELEGRAM ERROR]', error.message);
      break;
    }
  }
}

async function notifyDailyReport(state) {
  if (!telegramConfigured()) return;
  const day = new Date().toISOString().slice(0, 10);
  if (state.lastDailyReportDay === day) return;

  try {
    const messages = [...performanceMessages(state), symbolReportMessage(state)];
    for (const message of messages) {
      const delivery = await sendTelegram(message);
      if (!delivery.sent) return;
    }
    state.lastDailyReportDay = day;
    await saveSignalState(state);
  } catch (error) {
    console.error('[DAILY REPORT ERROR]', error.message);
  }
}

function candidateIsFresh(candidate) {
  const now = Date.now();
  const checkedAt = Date.parse(candidate.priceCheckedAt);
  const validUntil = Date.parse(candidate.validUntil);
  const maxAge = (CONFIG.MAX_QUOTE_AGE_SECONDS || 90) * 1000;

  if (!Number.isFinite(checkedAt) || !Number.isFinite(validUntil)) return false;
  const age = now - checkedAt;
  return age >= 0 && age <= maxAge && now < validUntil;
}

async function saveDashboardData(output, state, sentCount, liveRadarSent, skipStats) {
  try {
    await fs.mkdir(path.dirname(DASHBOARD_FILE), { recursive: true });
    const payload = {
      updatedAt: new Date().toISOString(),
      success: output.success,
      strategyVersion: STRATEGY_VERSION,
      marketRegime: output.marketRegime,
      btcIntel: output.btcIntel ?? null,
      stats: {
        ...output.stats,
        newSignalsSent: sentCount,
        liveRadarUpdatesSent: liveRadarSent,
        trackedRecords: Object.keys(state.signals).length,
        candidateSkips: skipStats,
      },
      rankedCandidates: output.rankedCandidates ?? [],
      filterStats: output.filterStats ?? {},
    };
    const temporary = DASHBOARD_FILE + '.tmp';
    await fs.writeFile(temporary, JSON.stringify(payload, null, 2), 'utf8');
    await fs.rename(temporary, DASHBOARD_FILE);
  } catch (error) {
    console.error('[DASHBOARD JSON ERROR]', error.message);
  }
}

async function main() {
  const state = await loadSignalState();
  await saveSignalState(state);
  await updateTrackedSignals(state);

  const liveRadarSent = await notifyLiveRadarUpdates(state);
  await notifyResults(state);
  await notifyDailyReport(state);

  // اجرای اسکن متمرکز بر ساختار کف و سقف
  const output = await scanGateMarkets();
  const candidates = Array.isArray(output.rankedCandidates) ? output.rankedCandidates : [];

  if (output.success && output.stats?.scanned > 0) {
    try {
      const stored = await saveMarketSnapshot(candidates);
      console.log('[STORAGE]', { historyCount: stored.historyCount, summaryCount: stored.summaryCount });
    } catch (error) {
      console.error('[STORAGE ERROR]', error.message);
      process.exitCode = 1;
    }
  }

  const strategy = strategyKey(STRATEGY_VERSION, CONFIG);
  let sentCount = 0;
  const skipStats = {
    staleOrExpired: 0,
    registerDenied: 0,
    telegramNotConfigured: 0,
    deliveryUnknown: 0,
    notSent: 0,
  };

  if (!telegramConfigured()) {
    skipStats.telegramNotConfigured = candidates.length;
    console.warn('[TELEGRAM] Credentials missing; skipping signal dispatch.');
  } else if (output.success) {
    for (const candidate of candidates) {
      if (!candidateIsFresh(candidate)) {
        skipStats.staleOrExpired++;
        continue;
      }
      if (!canRegister(state, candidate, strategy)) {
        skipStats.registerDenied++;
        continue;
      }

      const history = symbolHistoryLine(symbolStats(state, candidate.symbol));
      const capsule = buildCompactCapsule(candidate);
      const signal = createSignal(candidate, strategy, CONFIG);

      // ثبت مشخصات اختصاصی ساختار
      signal.signalType = 'STRUCTURAL';
      signal.btcIntel = candidate.btcIntel ?? null;
      signal.reasons = candidate.reasons ?? [];
      signal.grade = candidate.grade ?? 'A';
      signal.entryChecklist = candidate.entryChecklist ?? null;
      signal.strengthVsBtc = candidate.strengthVsBtc ?? null;

      state.signals[signal.id] = signal;
      await saveSignalState(state);

      try {
        const fullMessage = [
          signalMessage(candidate, signal.id, output.marketRegime),
          '━━━━━━━━━━━━━━━━━━',
          capsule,
          '━━━━━━━━━━━━━━━━━━',
          history,
        ].join('\n');

        const delivery = await sendTelegram(fullMessage);
        if (delivery.sent) {
          markDelivered(signal, delivery);
          sentCount++;
        } else {
          signal.status = 'NOT_SENT';
          signal.deliveryNote = delivery.reason;
          skipStats.notSent++;
        }
      } catch (error) {
        signal.status = 'DELIVERY_UNKNOWN';
        signal.deliveryNote = error.message;
        skipStats.deliveryUnknown++;
        console.error('[SIGNAL TELEGRAM ERROR]', error.message);
      }

      await saveSignalState(state);
      if (signal.status === 'DELIVERY_UNKNOWN') break;
    }
  }

  await saveSignalState(state);
  await saveDashboardData(output, state, sentCount, liveRadarSent, skipStats);

  console.log(
    '[SCANNER RESULT]',
    JSON.stringify(
      {
        scanned: output.stats?.scanned,
        candidatesFound: candidates.length,
        newSignalsSent: sentCount,
        liveRadarUpdatesSent: liveRadarSent,
        trackedRecords: Object.keys(state.signals).length,
      },
      null,
      2
    )
  );

  if (!output.success) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error('[FATAL ERROR]', error?.stack ?? error);
  process.exitCode = 1;
}
