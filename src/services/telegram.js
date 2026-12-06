/**
 * src/services/telegram.js
 *
 * Telegram notification service for structural signals.
 *
 * Supports:
 * - New signal alerts
 * - Active-position status messages
 * - Live tracker updates
 * - Daily performance reports
 * - Scan summaries
 * - Notification deduplication
 */

import fs from 'node:fs';
import path from 'node:path';

const CACHE_FILE = path.join(
  process.cwd(),
  'data',
  'telegram-sent-cache.json'
);

const NOTIFICATION_TTL_MS = 2 * 60 * 60 * 1000;

function escapeHtml(text) {
  if (typeof text !== 'string') {
    return String(text ?? '');
  }

  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeNumber(value, fallback = null) {
  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : fallback;
}

function formatPrice(value) {
  const number = safeNumber(value);

  if (number === null) {
    return '---';
  }

  if (number === 0) {
    return '0';
  }

  if (Math.abs(number) < 0.0001) {
    return number.toFixed(8);
  }

  if (Math.abs(number) < 1) {
    return number.toFixed(6);
  }

  if (Math.abs(number) < 100) {
    return number.toFixed(4);
  }

  return number.toLocaleString(
    'en-US',
    {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }
  );
}

function formatNumber(value, decimals = 2) {
  const number = safeNumber(value);

  if (number === null) {
    return '---';
  }

  return number.toFixed(decimals);
}

function formatDateTime(value) {
  if (!value) {
    return '---';
  }

  const date = new Date(value);

  if (!Number.isFinite(date.getTime())) {
    return '---';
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

function formatR(value) {
  const number = safeNumber(value);

  if (number === null) {
    return '---';
  }

  return `${number > 0 ? '+' : ''}${number.toFixed(2)}R`;
}

function getDirectionText(direction) {
  return direction === 'LONG'
    ? '🟢 خرید (LONG)'
    : '🔴 فروش (SHORT)';
}

function getStatusText(status) {
  const statuses = {
    PENDING: '🟡 در انتظار تأیید',
    ACTIVE: '🟢 فعال',
    RISK_FREE: '🛡 بدون ریسک',
    CLOSED_TP: '🎯 بسته‌شده با موفقیت',
    CLOSED_SL: '🛑 بسته‌شده در حد ضرر',
    CLOSED_BE: '🛡 بسته‌شده بدون ضرر',
    CLOSED_MANUAL: '✋ بسته‌شده دستی',
    INVALIDATED: '♻️ ساختار باطل شد',
    EXPIRED: '⌛ اعتبار سیگنال تمام شد'
  };

  return statuses[status] ?? status ?? 'نامشخص';
}

function getResultText(result) {
  const results = {
    WIN: '✅ موفق',
    LOSS: '❌ ناموفق',
    BREAKEVEN: '➖ بدون سود و زیان',
    INVALID: '♻️ باطل',
    EXPIRED: '⌛ منقضی'
  };

  return results[result] ?? 'نامشخص';
}

function getMarketContextText(context) {
  if (!context) {
    return 'نامشخص';
  }

  const regime = context.regime ?? 'نامشخص';
  const trend = context.trend ?? 'نامشخص';
  const phase = context.phase ?? 'نامشخص';

  return `رژیم: ${regime} | جهت: ${trend} | فاز: ${phase}`;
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

export class TelegramService {
  constructor() {
    this.botToken =
      process.env.TELEGRAM_BOT_TOKEN || '';

    this.chatId =
      process.env.TELEGRAM_CHAT_ID || '';

    this.sentCache = this.loadCache();
  }

  loadCache() {
    try {
      if (!fs.existsSync(CACHE_FILE)) {
        return {};
      }

      const parsed = JSON.parse(
        fs.readFileSync(CACHE_FILE, 'utf8')
      );

      return parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
        ? parsed
        : {};
    } catch (error) {
      console.error(
        `[TELEGRAM] Failed to load cache: ${error.message}`
      );

      return {};
    }
  }

  saveCache() {
    try {
      atomicWriteJson(
        CACHE_FILE,
        this.sentCache
      );

      return true;
    } catch (error) {
      console.error(
        `[TELEGRAM] Failed to save cache: ${error.message}`
      );

      return false;
    }
  }

  isDuplicate(cacheKey) {
    const timestamp =
      safeNumber(
        this.sentCache[cacheKey],
        0
      );

    if (!timestamp) {
      return false;
    }

    return (
      Date.now() - timestamp <
      NOTIFICATION_TTL_MS
    );
  }

  markAsSent(cacheKey) {
    this.sentCache[cacheKey] = Date.now();
    this.saveCache();
  }

  async sendMessage(text) {
    if (!this.botToken || !this.chatId) {
      console.log(
        '[TELEGRAM] Token or Chat ID missing. Skipping alert.'
      );

      return false;
    }

    const url =
      `https://api.telegram.org/bot${this.botToken}/sendMessage`;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          chat_id: this.chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      });

      const data = await response.json();

      if (!data.ok) {
        console.error(
          `[TELEGRAM ERROR] ${data.description}`
        );

        return false;
      }

      return true;
    } catch (error) {
      console.error(
        `[TELEGRAM EXCEPTION] ${error.message}`
      );

      return false;
    }
  }

  buildSignalMessage(signal) {
    const directionText =
      getDirectionText(signal.direction);

    const score =
      safeNumber(
        signal.purityScore ??
        signal.confidenceScore
      );

    const scoreText =
      score !== null
        ? `${score.toFixed(1)}/100`
        : '---';

    const relativeStrength =
      signal.relativeStrength;

    const relativeText =
      relativeStrength?.label
        ? `${relativeStrength.label} (${formatNumber(relativeStrength.score, 1)}/100)`
        : 'نامشخص';

    const structure =
      signal.structure?.['15m'];

    const structureText =
      structure?.direction
        ? `${structure.direction} | قدرت ${formatNumber(structure.strength, 2)}`
        : 'نامشخص';

    const marketPhase =
      signal.marketPhase ??
      signal.marketContext?.phase ??
      'نامشخص';

    const stopPolicy = signal.isRiskFree
      ? 'حد ضرر به نقطه ورود منتقل شده و معامله بدون ریسک است.'
      : 'حد ضرر ساختاری فعال است؛ جابه‌جایی Stop پس از تأیید ادامه ساختار انجام می‌شود.';

    const lines = [
      '🎯 <b>سیگنال ساختاری Gate.io</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      `💎 <b>کیفیت ساختار:</b> ${scoreText}`,
      `🔹 <b>نماد:</b> #${escapeHtml(signal.symbol)}`,
      `📊 <b>جهت:</b> ${directionText}`,
      `⏱️ <b>تایم‌فریم اجرا:</b> 15m`,
      `🧭 <b>تایم‌فریم‌های زمینه:</b> 1h و 4h`,
      '━━━━━━━━━━━━━━━━━━━━',
      `💰 <b>ورود:</b> <code>${formatPrice(signal.entryPrice)}</code>`,
      `🛑 <b>حد ضرر ساختاری:</b> <code>${formatPrice(signal.stopLoss)}</code>`,
      `🎯 <b>هدف ساختاری:</b> <code>${formatPrice(signal.targetPrice ?? signal.singleTp)}</code>`,
      `⚖️ <b>نسبت ریسک به بازده:</b> <code>${formatNumber(signal.rrRatio, 2)}</code>`,
      `📏 <b>فاصله ورود تا Stop:</b> ${formatNumber(signal.slDistancePct, 2)}%`,
      `📈 <b>بازده اسپات تا هدف:</b> ${formatNumber(signal.spotGainPct ?? signal.expectedProfitPct, 2)}%`,
      '━━━━━━━━━━━━━━━━━━━━',
      `🧱 <b>ساختار 15m:</b> ${structureText}`,
      `📍 <b>فاز بازار ارز:</b> ${marketPhase}`,
      `💪 <b>قدرت نسبت به BTC:</b> ${relativeText}`,
      `🌡️ <b>زمینه BTC:</b> ${getMarketContextText(signal.marketContext)}`,
      `🛡 <b>سیاست Stop:</b> ${escapeHtml(stopPolicy)}`,
      `📝 <b>دلیل ورود:</b> ${escapeHtml(signal.reason || signal.setupReason || 'ساختار بازار تأیید شده است.')}`,
      '━━━━━━━━━━━━━━━━━━━━',
      `🕒 <b>زمان شناسایی:</b> ${formatDateTime(signal.detectedAt ?? signal.createdAt)}`,
      `📣 <b>زمان صدور:</b> ${formatDateTime(signal.publishedAt ?? signal.createdAt)}`,
      `🚀 <b>زمان ورود:</b> ${formatDateTime(signal.enteredAt ?? signal.createdAt)}`,
      `🆔 <b>شناسه سیگنال:</b> <code>${escapeHtml(signal.id ?? '---')}</code>`
    ];

    return lines.join('\n');
  }

  async sendSignalAlert(signal) {
    if (!signal || !signal.symbol) {
      return false;
    }

    const cacheKey =
      `SIGNAL_${signal.setupKey ?? signal.id ?? `${signal.symbol}_${signal.direction}`}`;

    if (this.isDuplicate(cacheKey)) {
      console.log(
        `[TELEGRAM] Recent signal already sent: ${signal.symbol}`
      );

      return false;
    }

    const message =
      this.buildSignalMessage(signal);

    const success =
      await this.sendMessage(message);

    if (success) {
      this.markAsSent(cacheKey);
    }

    return success;
  }

  async sendNewSignalAlert(signal) {
    return this.sendSignalAlert(signal);
  }

  async sendSignalStatusAlert(signal) {
    if (!signal || !signal.symbol) {
      return false;
    }

    const cacheKey =
      `STATUS_${signal.signalId ?? signal.id}_${signal.status}`;

    if (this.isDuplicate(cacheKey)) {
      return false;
    }

    const currentPrice =
      safeNumber(
        signal.currentPrice ??
        signal.lastPrice
      );

    const lines = [
      '🧭 <b>وضعیت زنده موقعیت ساختاری</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      `🔹 <b>نماد:</b> #${escapeHtml(signal.symbol)}`,
      `📊 <b>جهت:</b> ${getDirectionText(signal.direction)}`,
      `🟢 <b>وضعیت:</b> ${getStatusText(signal.status)}`,
      '━━━━━━━━━━━━━━━━━━━━',
      `💰 <b>ورود:</b> <code>${formatPrice(signal.entryPrice)}</code>`,
      `📍 <b>قیمت فعلی:</b> <code>${formatPrice(currentPrice)}</code>`,
      `🛑 <b>حد ضرر فعلی:</b> <code>${formatPrice(signal.stopLoss)}</code>`,
      `🎯 <b>هدف:</b> <code>${formatPrice(signal.targetPrice)}</code>`,
      `⏱️ <b>مدت حضور:</b> ${escapeHtml(signal.finalAge || signal.timeInTrade || 'نامشخص')}`,
      '━━━━━━━━━━━━━━━━━━━━',
      `🌡️ <b>وضعیت فعلی BTC:</b> ${getMarketContextText(signal.currentMarketContext || signal.marketContext)}`,
      `💪 <b>قدرت نسبی:</b> ${signal.relativeStrength?.label ?? 'نامشخص'}`,
      `🧱 <b>فاز بازار:</b> ${signal.marketPhase ?? 'نامشخص'}`,
      `📝 <b>پیام دستیار:</b> ${escapeHtml(signal.description || signal.message || 'ساختار معامله همچنان برقرار است؛ در صورت ابطال ساختاری تصمیم به‌روزرسانی می‌شود.')}`,
      `🕒 <b>زمان:</b> ${formatDateTime(new Date().toISOString())}`
    ];

    const success =
      await this.sendMessage(lines.join('\n'));

    if (success) {
      this.markAsSent(cacheKey);
    }

    return success;
  }

  async sendScanSummary(...args) {
    const payload = args[0] || {};

    const count = Array.isArray(payload)
      ? payload.length
      : safeNumber(
          payload.count ??
          payload.signalsCount ??
          payload.candidates?.length ??
          payload.setups?.length,
          0
        );

    if (count === 0) {
      return true;
    }

    const message = [
      '📊 <b>خلاصه اسکن ساختاری دوره‌ای</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      `🎯 <b>ستاپ‌های ساختاری شناسایی‌شده:</b> ${count}`,
      '💎 ستاپ‌ها براساس ساختار 15m و زمینه 1h/4h رتبه‌بندی شده‌اند.',
      '🛡 هر موقعیت حد ضرر و هدف ساختاری دارد و تا تعیین نتیجه نهایی در داشبورد باقی می‌ماند.',
      `⏱️ <b>زمان اسکن:</b> ${formatDateTime(new Date().toISOString())}`
    ].join('\n');

    return this.sendMessage(message);
  }

  async sendDailyReport(report = {}) {
    const wins =
      safeNumber(report.wins, 0);

    const losses =
      safeNumber(report.losses, 0);

    const breakeven =
      safeNumber(report.breakeven, 0);

    const issued =
      safeNumber(report.issued, 0);

    const entered =
      safeNumber(report.entered, 0);

    const closed =
      safeNumber(report.closed, 0);

    const active =
      safeNumber(report.active, 0);

    const total =
      wins + losses + breakeven;

    const winRate =
      safeNumber(
        report.winRate,
        total > 0
          ? Number(
              ((wins / total) * 100).toFixed(1)
            )
          : 0
      );

    const netPnlR =
      safeNumber(
        report.netPnlR ??
        report.totalR ??
        report.pnl ??
        report.totalPnL,
        0
      );

    const expectancyR =
      safeNumber(
        report.expectancyR,
        0
      );

    const grossProfitR =
      safeNumber(
        report.grossProfitR,
        0
      );

    const grossLossR =
      safeNumber(
        report.grossLossR,
        0
      );

    const date = report.date
      ? formatDateTime(`${report.date}T12:00:00Z`)
      : formatDateTime(new Date().toISOString());

    const message = [
      '📊 <b>گزارش عملکرد روزانه سیگنال‌های ساختاری</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      `📅 <b>تاریخ گزارش:</b> ${date}`,
      `📣 <b>سیگنال‌های صادرشده:</b> ${issued}`,
      `🚀 <b>سیگنال‌های واردشده:</b> ${entered}`,
      `🎯 <b>سیگنال‌های بسته‌شده:</b> ${closed}`,
      `🟢 <b>فعال در پایان گزارش:</b> ${active}`,
      '━━━━━━━━━━━━━━━━━━━━',
      `✅ <b>موفق:</b> ${wins}`,
      `🛑 <b>ناموفق:</b> ${losses}`,
      `➖ <b>بدون سود و زیان:</b> ${breakeven}`,
      `🏆 <b>نرخ موفقیت:</b> ${winRate}%`,
      `📈 <b>سود ناخالص:</b> ${formatR(grossProfitR)}`,
      `📉 <b>زیان ناخالص:</b> ${formatR(-grossLossR)}`,
      `💰 <b>نتیجه خالص:</b> ${formatR(netPnlR)}`,
      `🧠 <b>امید ریاضی هر معامله:</b> ${formatR(expectancyR)}`,
      '━━━━━━━━━━━━━━━━━━━━',
      'ℹ️ عملکرد براساس R واقعی محاسبه شده است و به اهرم یا قیمت‌های ساختگی وابسته نیست.'
    ].join('\n');

    return this.sendMessage(message);
  }

  async sendTrackerUpdateAlert(update) {
    if (!update || !update.symbol) {
      return false;
    }

    const cacheKey =
      `TRACKER_${update.signalId ?? update.id}_${update.type ?? update.status}`;

    if (this.isDuplicate(cacheKey)) {
      return false;
    }

    const rMultiple =
      safeNumber(
        update.rMultiple
      );

    const spotGainPct =
      safeNumber(
        update.spotGainPct
      );

    const lines = [
      '🔔 <b>به‌روزرسانی موقعیت ساختاری</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      `🔹 <b>نماد:</b> #${escapeHtml(update.symbol)}`,
      `📊 <b>جهت:</b> ${getDirectionText(update.direction)}`,
      `📢 <b>رویداد:</b> ${escapeHtml(update.title || 'تغییر وضعیت')}`,
      `📝 <b>جزئیات:</b> ${escapeHtml(update.description || '')}`,
      `🟢 <b>وضعیت:</b> ${getStatusText(update.status)}`,
      `🏁 <b>نتیجه:</b> ${getResultText(update.result)}`
    ];

    if (update.entryPrice !== undefined) {
      lines.push(
        `💰 <b>ورود:</b> <code>${formatPrice(update.entryPrice)}</code>`
      );
    }

    if (update.exitPrice !== undefined) {
      lines.push(
        `🚪 <b>خروج:</b> <code>${formatPrice(update.exitPrice)}</code>`
      );
    }

    if (rMultiple !== null) {
      lines.push(
        `📈 <b>نتیجه واقعی:</b> <code>${formatR(rMultiple)}</code>`
      );
    }

    if (spotGainPct !== null) {
      lines.push(
        `📊 <b>بازده اسپات:</b> ${formatNumber(spotGainPct, 2)}%`
      );
    }

    if (update.finalAge) {
      lines.push(
        `⏱️ <b>مدت حضور:</b> ${escapeHtml(update.finalAge)}`
      );
    }

    lines.push(
      '━━━━━━━━━━━━━━━━━━━━',
      `🕒 <b>زمان:</b> ${formatDateTime(new Date().toISOString())}`
    );

    const success =
      await this.sendMessage(lines.join('\n'));

    if (success) {
      this.markAsSent(cacheKey);
    }

    return success;
  }
}

export const telegramService =
  new TelegramService();

export default telegramService;
