import 'dotenv/config';

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  scanGateMarkets,
  CONFIG,
  STRATEGY_VERSION,
} from './scanner/marketScanner.js';

import {
  saveMarketSnapshot,
} from './storage/marketStorage.js';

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

const FINAL_STATUSES = [
  'CLOSED',
  'AMBIGUOUS',
  'EXPIRED_NO_ENTRY',
];

const DASHBOARD_FILE = path.resolve(
  process.cwd(),
  'data',
  'latest-scan.json'
);

function needsResultNotification(signal) {
  return (
    signal.sentAt &&
    !signal.resultNotified &&
    FINAL_STATUSES.includes(signal.status)
  );
}

function displayNumber(value, digits = 2) {
  return Number.isFinite(value)
    ? value.toFixed(digits)
    : 'نامشخص';
}

/*
 * فقط اطلاعات موجود را نمایش می‌دهیم.
 * تعداد شروط و امتیاز، احتمال موفقیت نیستند.
 */
function buildCompactCapsule(candidate) {
  const btc = candidate.btcIntel;

  let stageText = 'وضعیت نامشخص';

  if (candidate.stage === 'EARLY_UNCONFIRMED') {
    stageText = 'شکست احتمالی؛ کندل تأیید نشده است';
  } else if (candidate.stage === 'CONFIRMED_5M') {
    stageText = 'شکست با کندل پنج‌دقیقه‌ای بسته‌شده';
  }

  const lines = [
    '🔎 وضعیت: ' + stageText,

    '• زمان دریافت قیمت: ' +
      (candidate.priceCheckedAt ?? 'نامشخص'),

    '• زمان پایان اعتبار هشدار: ' +
      (candidate.validUntil ?? 'نامشخص'),

    '• سطح بررسی‌شده: ' +
      displayNumber(candidate.breakoutLevel, 8),

    '• نسبت حجم کندل پنج‌دقیقه‌ای بسته‌شده: ' +
      (
        Number.isFinite(candidate.volumeRatio5m)
          ? displayNumber(candidate.volumeRatio5m) + ' برابر'
          : 'نامشخص'
      ),

    '• تغییر BTC در شش ساعت بسته‌شده: ' +
      (
        Number.isFinite(btc?.change6hPct)
          ? displayNumber(btc.change6hPct) + '%'
          : 'نامشخص'
      ),

    '• تفاوت بازده ارز و BTC در شش ساعت: ' +
      (
        Number.isFinite(candidate.relativeToBtc6hPct)
          ? displayNumber(candidate.relativeToBtc6hPct) +
            ' واحد درصد'
          : 'نامشخص'
      ),

    '⚠️ این هشدار و سطوح آن فرضی‌اند؛ سفارش واقعی اجرا نمی‌شود.',

    '⚠️ تعداد شروط برقرار، احتمال موفقیت یا تضمین سود نیست.',
  ];

  if (candidate.riskNote) {
    lines.push('⚠️ ' + candidate.riskNote);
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
        const delivery = await sendTelegram(
          alert.text,
          replyId
        );

        if (!delivery.sent) {
          remainingAlerts.push(alert);
          continue;
        }

        liveSent++;
        signal.alertHistory ??= [];

        /*
         * برخی نسخه‌های ردیاب پیام را هنگام ساخت
         * در alertHistory ثبت می‌کنند. همان رویداد
         * را دوباره به تاریخچه اضافه نمی‌کنیم.
         */
        const existing = alert.time
          ? signal.alertHistory.find(entry =>
              entry.key === alert.key &&
              entry.text === alert.text &&
              entry.time === alert.time
            )
          : null;

        if (existing) {
          existing.deliveredAt =
            delivery.confirmedAt ?? null;
        } else {
          const last = signal.alertHistory.at(-1);

          if (!last || last.text !== alert.text) {
            signal.alertHistory.push({
              key: alert.key,
              text: alert.text,

              // زمان رخداد، اگر ردیاب ثبت کرده باشد.
              time:
                alert.time ??
                delivery.confirmedAt ??
                new Date().toISOString(),

              deliveredAt:
                delivery.confirmedAt ?? null,
            });
          }
        }
      } catch (error) {
        console.error(
          '[LIVE RADAR TELEGRAM]',
          error.message
        );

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

    /*
     * رفتار قبلی حفظ شده است:
     * انقضای بدون ورود در تلگرام پیام جدا ندارد.
     */
    if (signal.status === 'EXPIRED_NO_ENTRY') {
      signal.resultNotified = true;
      signal.resultNotifiedAt =
        new Date().toISOString();

      await saveSignalState(state);
      continue;
    }

    try {
      const replyId =
        signal.messageIds?.[0] ?? null;

      const history = symbolHistoryLine(
        symbolStats(state, signal.symbol)
      );

      const delivery = await sendTelegram(
        resultMessage(signal) +
          '\n━━━━━━━━━━━━━━━━━━\n' +
          history,
        replyId
      );

      if (delivery.sent) {
        signal.resultNotified = true;
        signal.resultNotifiedAt =
          delivery.confirmedAt;

        await saveSignalState(state);
      }
    } catch (error) {
      console.error(
        '[RESULT TELEGRAM]',
        error.message
      );

      break;
    }
  }
}

async function notifyDailyReport(state) {
  if (!telegramConfigured()) return;

  const day = new Date().toISOString().slice(0, 10);

  if (state.lastDailyReportDay === day) return;

  try {
    const messages = [
      ...performanceMessages(state),
      symbolReportMessage(state),
    ];

    for (const message of messages) {
      const delivery = await sendTelegram(message);

      if (!delivery.sent) return;
    }

    state.lastDailyReportDay = day;
    await saveSignalState(state);
  } catch (error) {
    console.error(
      '[DAILY REPORT]',
      error.message
    );
  }
}

function candidateIsFresh(candidate) {
  const now = Date.now();

  const checkedAt = Date.parse(
    candidate.priceCheckedAt
  );

  const validUntil = Date.parse(
    candidate.validUntil
  );

  const maxAge =
    CONFIG.MAX_QUOTE_AGE_SECONDS * 1000;

  if (
    !Number.isFinite(checkedAt) ||
    !Number.isFinite(validUntil) ||
    !Number.isFinite(maxAge)
  ) {
    return false;
  }

  const age = now - checkedAt;

  return (
    age >= 0 &&
    age <= maxAge &&
    now < validUntil
  );
}

async function saveDashboardData(
  output,
  state,
  sentCount,
  liveRadarSent,
  skipStats
) {
  try {
    await fs.mkdir(
      path.dirname(DASHBOARD_FILE),
      { recursive: true }
    );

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
        trackedRecords:
          Object.keys(state.signals).length,
        candidateSkips: skipStats,
      },

      rankedCandidates:
        output.rankedCandidates ?? [],

      /*
       * موارد رصد جدا از سیگنال‌های ثبت‌شده نگهداری
       * می‌شوند و معامله فرضی محسوب نمی‌شوند.
       * این فهرست فقط مربوط به آخرین اسکن است.
       */
      watchCandidates:
        output.watchCandidates ?? [],

      nearMisses:
        output.nearMisses ?? [],

      filterStats:
        output.filterStats ?? {},

      dataQuality:
        output.dataQuality ?? null,
    };

    const temporary = DASHBOARD_FILE + '.tmp';

    await fs.writeFile(
      temporary,
      JSON.stringify(payload, null, 2),
      'utf8'
    );

    await fs.rename(
      temporary,
      DASHBOARD_FILE
    );
  } catch (error) {
    console.error(
      '[DASHBOARD JSON]',
      error.message
    );
  }
}

async function main() {
  const state = await loadSignalState();

  await saveSignalState(state);
  await updateTrackedSignals(state);

  const liveRadarSent =
    await notifyLiveRadarUpdates(state);

  await notifyResults(state);
  await notifyDailyReport(state);

  const output = await scanGateMarkets();

  const candidates = Array.isArray(
    output.rankedCandidates
  )
    ? output.rankedCandidates
    : [];

  const watches = Array.isArray(
    output.watchCandidates
  )
    ? output.watchCandidates
    : [];

  if (
    output.success &&
    output.stats.scanned > 0
  ) {
    try {
      const stored = await saveMarketSnapshot(
        candidates
      );

      console.log('[STORAGE]', {
        historyCount: stored.historyCount,
        summaryCount: stored.summaryCount,
      });
    } catch (error) {
      console.error(
        '[STORAGE]',
        error.message
      );

      process.exitCode = 1;
    }
  }

  const strategy = strategyKey(
    STRATEGY_VERSION,
    CONFIG
  );

  let sentCount = 0;

  const skipStats = {
    staleOrExpired: 0,
    registerDenied: 0,
    telegramNotConfigured: 0,
    deliveryUnknown: 0,
    notSent: 0,
  };

  if (!telegramConfigured()) {
    skipStats.telegramNotConfigured =
      candidates.length;

    console.warn(
      '[TELEGRAM] Missing credentials; no new signals registered.'
    );
  } else if (output.success) {
    for (const candidate of candidates) {
      /*
       * تازگی را پیش از بررسی امکان ثبت کنترل می‌کنیم.
       */
      if (!candidateIsFresh(candidate)) {
        skipStats.staleOrExpired++;

        console.log(
          '[CANDIDATE SKIP]',
          JSON.stringify({
            symbol: candidate.symbol,
            side: candidate.side,
            stage: candidate.stage ?? null,
            reason: 'STALE_OR_EXPIRED',
          })
        );

        continue;
      }

      if (!canRegister(state, candidate, strategy)) {
        skipStats.registerDenied++;

        /*
         * بدون بررسی تابع canRegister نمی‌توان
         * علت دقیق رد شدن را تعیین کرد.
         */
        console.log(
          '[CANDIDATE SKIP]',
          JSON.stringify({
            symbol: candidate.symbol,
            side: candidate.side,
            stage: candidate.stage ?? null,
            reason: 'CAN_REGISTER_RETURNED_FALSE',
          })
        );

        continue;
      }

      const history = symbolHistoryLine(
        symbolStats(state, candidate.symbol)
      );

      const capsule = buildCompactCapsule(
        candidate
      );

      const signal = createSignal(
        candidate,
        strategy,
        CONFIG
      );

      signal.liveInsight =
        candidate.liveInsight ?? null;

      signal.btcIntel =
        candidate.btcIntel ?? null;

      signal.reasons =
        candidate.reasons ?? [];

      signal.grade =
        candidate.grade ?? signal.grade ?? null;

      signal.isIntrabar =
        candidate.isIntrabar ?? false;

      signal.stage =
        candidate.stage ?? null;

      signal.breakoutLevel =
        candidate.breakoutLevel ?? null;

      signal.entryChecklist =
        candidate.entryChecklist ??
        signal.entryChecklist ??
        null;

      state.signals[signal.id] = signal;

      await saveSignalState(state);

      try {
        const fullMessage = [
          signalMessage(
            candidate,
            signal.id,
            output.marketRegime
          ),

          '━━━━━━━━━━━━━━━━━━',

          capsule,

          '━━━━━━━━━━━━━━━━━━',

          history,
        ].join('\n');

        const delivery = await sendTelegram(
          fullMessage
        );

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

        console.error(
          '[SIGNAL TELEGRAM]',
          error.message
        );
      }

      await saveSignalState(state);

      /*
       * خطای شبکه ممکن است پس از تحویل پیام رخ داده
       * باشد. به‌طور خودکار همان سیگنال را تکرار نمی‌کنیم.
       */
      if (signal.status === 'DELIVERY_UNKNOWN') {
        break;
      }
    }
  }

  await saveSignalState(state);

  await saveDashboardData(
    output,
    state,
    sentCount,
    liveRadarSent,
    skipStats
  );

  console.log(
    '[WATCH SUMMARY]',
    JSON.stringify({
      count: watches.length,

      sample: watches.slice(0, 10).map(item => ({
        symbol: item.symbol,
        side: item.side,
        status: item.status,
        price: item.price,
        level: item.level,
        priceCheckedAt: item.priceCheckedAt,
      })),
    })
  );

  console.log(
    '[SCANNER RESULT]',
    JSON.stringify(
      {
        ...output.stats,

        successfulMarkets:
          output.stats.success,

        success:
          output.success,

        newSignalsSent:
          sentCount,

        liveRadarUpdatesSent:
          liveRadarSent,

        trackedRecords:
          Object.keys(state.signals).length,

        candidateSkips:
          skipStats,

        filterStats:
          output.filterStats,
      },
      null,
      2
    )
  );

  if (!output.success) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(
    '[FATAL]',
    error?.stack ?? error
  );

  process.exitCode = 1;
        }
