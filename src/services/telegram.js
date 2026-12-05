/**
 * src/services/telegram.js
 * 
 * سرویس تلگرام اسکالپ اسنایپر مجهز به کش ضد اسپم و کلاینت بومی Node.js fetch
 */

import fs from 'fs';
import path from 'path';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

// مسیر کش جهت جلوگیری از ارسال پیام‌های تکراری
const CACHE_FILE = path.resolve(process.cwd(), 'data', 'telegram-sent-cache.json');

function loadSentCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (typeof raw === 'object' && raw !== null) return raw;
    }
  } catch {}
  return {};
}

function saveSentCache(cache) {
  try {
    const dir = path.dirname(CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
  } catch {}
}

const sentCache = loadSentCache();

/**
 * بررسی عدم ارسال تکراری یک پیام در ۶ ساعت اخیر
 */
function isDuplicateAlert(cacheKey) {
  const now = Date.now();
  const SIX_HOURS = 6 * 60 * 60 * 1000;

  if (sentCache[cacheKey]) {
    const sentTime = sentCache[cacheKey];
    if (now - sentTime < SIX_HOURS) {
      return true; // پیام قبلاً ارسال شده
    }
  }

  sentCache[cacheKey] = now;
  saveSentCache(sentCache);
  return false;
}

/**
 * ارسال پیام مستقیم به تلگرام با استفاده از fetch بومی
 */
export async function sendTelegramMessage(text, options = {}) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log('[Telegram Local Mock]:\n', text);
    return false;
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const body = {
    chat_id: TELEGRAM_CHAT_ID,
    text: text,
    parse_mode: options.parseMode || 'HTML',
    disable_web_page_preview: true
  };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!res.ok) {
      const errTxt = await res.text();
      console.error('[Telegram API Error]:', errTxt);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[Telegram Send Error]:', err.message);
    return false;
  }
}

/**
 * ارسال سیگنال جدید اسکالپ
 */
export async function sendSignalAlert(sig) {
  if (!sig) return false;
  const cacheKey = `SIGNAL_${sig.symbol}_${sig.direction}_${sig.createdAt || Date.now()}`;
  if (isDuplicateAlert(cacheKey)) {
    return false;
  }

  const isLong = sig.direction === 'LONG';
  const icon = isLong ? '🟢 <b>خرید پرشتاب (LONG)</b>' : '🔴 <b>فروش پرشتاب (SHORT)</b>';
  const targetGain = sig.targetGainPct || (sig.singleTp && sig.entryPrice ? (Math.abs(sig.singleTp - sig.entryPrice) / sig.entryPrice * 100).toFixed(2) : '1.5');
  const stopDist = sig.stopDistancePct || (sig.structuralStop && sig.entryPrice ? (Math.abs(sig.entryPrice - sig.structuralStop) / sig.entryPrice * 100).toFixed(2) : '0.7');

  const text = `
⚡️ <b>شکار نقدینگی و صدور سیگنال اسکالپ</b>
══════════════════════
نماد: <b>#${sig.symbol.replace('/', '_')}</b>
جهت: ${icon}
قیمت ورود: <code>${sig.entryPrice}</code>
باکس ورود: <code>${sig.entryMin || sig.entryPrice} - ${sig.entryMax || sig.entryPrice}</code>
──────────────────────
🏁 <b>تک‌تارگت فرانت‌ران (۱۰۰٪ خروج):</b> <code>${sig.singleTp}</code>
🔥 <b>سود اهرم ۱۰x:</b> +${(targetGain * 10).toFixed(1)}% | <b>۲۰x:</b> +${(targetGain * 20).toFixed(1)}%
🛑 <b>حد ضرر ساختاری (ابطال):</b> <code>${sig.structuralStop}</code> (-${stopDist}%)
⚖️ <b>نسبت R/R:</b> 1 : ${sig.rrRatio || '1.8'}
──────────────────────
🐋 <b>ردپای نهنگ:</b> ${sig.whaleTrap || 'شکار نقدینگی ساختار ماژور'}
⏰ <b>ساعت صدور:</b> ${sig.timePersian || new Date().toLocaleTimeString('fa-IR')}
══════════════════════
<i>استراتژی اختصاصی ۱۵ و ۵ دقیقه | خروج کامل در تارگت فرانت‌ران</i>
`.trim();

  return await sendTelegramMessage(text);
}

/**
 * ارسال هشدارهای تغییر وضعیت پوزیشن (تارگت، استاپ، ریسک‌فری)
 */
export async function sendTrackerUpdateAlert(update) {
  if (!update || !update.signal) return false;

  const sig = update.signal;
  const event = update.eventType;
  const cacheKey = `UPDATE_${sig.symbol}_${event}_${sig.id}`;

  if (isDuplicateAlert(cacheKey)) {
    return false;
  }

  let title = '';
  let color = '⚪️';

  if (event === 'TP_HIT') {
    title = '🎯 <b>اصابت تارگت فرانت‌ران (تسویه ۱۰۰٪ نقد)</b>';
    color = '🟢';
  } else if (event === 'SL_HIT') {
    title = '🛑 <b>فعال‌سازی حد ضرر ساختاری (خروج اضطراری)</b>';
    color = '🔴';
  } else if (event === 'BREAK_EVEN') {
    title = '🛡 <b>ریسک‌فری خودکار (Break-Even)</b>';
    color = '🟡';
  } else {
    title = 'ℹ️ <b>به‌روزرسانی موقعیت معاملاتی</b>';
  }

  const text = `
${color} ${title}
══════════════════════
نماد: <b>#${sig.symbol.replace('/', '_')}</b> (${sig.direction})
نرخ خروج/رویداد: <code>${update.price || sig.currentPrice}</code>
سود اهرم ۱۰x: <b>${update.gainLev10x >= 0 ? '+' : ''}${update.gainLev10x}%</b>
──────────────────────
📝 <b>شرح وضعیت:</b> ${update.message || 'پوزیشن بر اساس قوانین اسکالپ به‌روزرسانی شد.'}
⏰ <b>زمان رویداد:</b> ${new Date().toLocaleTimeString('fa-IR')}
══════════════════════
`.trim();

  return await sendTelegramMessage(text);
}

/**
 * ارسال گزارش عملکرد روزانه
 */
export async function sendDailyReport(report) {
  if (!report) return false;
  const cacheKey = `DAILY_REPORT_${report.date || new Date().toISOString().split('T')[0]}`;
  if (isDuplicateAlert(cacheKey)) {
    return false;
  }

  const stats = report.stats || report.performance || {};
  const text = `
📊 <b>گزارش عملکرد روزانه اسکالپ اسنایپر</b>
══════════════════════
📅 تاریخ: <b>${report.datePersian || report.date}</b>
🏆 نرخ برد: <b>${stats.winRate || 0}%</b>
🎯 تعداد تارگت موفق: <b>${stats.wins || 0}</b>
🛑 تعداد استاپ: <b>${stats.losses || 0}</b>
🔥 میانگین سود اهرم ۱۰x: <b>+${stats.avgGainLev10x || 0}%</b>
══════════════════════
`.trim();

  return await sendTelegramMessage(text);
}

/**
 * کلاس یکپارچه TelegramService جهت سازگاری با نمونه‌سازی (new TelegramService) و متدهای مستقیم
 */
export class TelegramService {
  constructor(options = {}) {
    this.botToken = options.botToken || TELEGRAM_BOT_TOKEN;
    this.chatId = options.chatId || TELEGRAM_CHAT_ID;
  }

  async sendMessage(text, options) {
    return sendTelegramMessage(text, options);
  }

  async sendTelegramMessage(text, options) {
    return sendTelegramMessage(text, options);
  }

  async sendSignalAlert(sig) {
    return sendSignalAlert(sig);
  }

  async sendSignal(sig) {
    return sendSignalAlert(sig);
  }

  async broadcastSignal(sig) {
    return sendSignalAlert(sig);
  }

  async sendTrackerUpdateAlert(update) {
    return sendTrackerUpdateAlert(update);
  }

  async sendDailyReport(report) {
    return sendDailyReport(report);
  }

  async sendDailyPerformanceReport(report) {
    return sendDailyReport(report);
  }

  async sendStatusMessage(msg) {
    return sendTelegramMessage(msg);
  }

  async sendPeriodicStatusMessage(msg) {
    return sendTelegramMessage(msg);
  }

  // متدهای ایستا (Static) جهت فراخوانی مستقیم بدون new
  static async sendMessage(text, options) { return sendTelegramMessage(text, options); }
  static async sendTelegramMessage(text, options) { return sendTelegramMessage(text, options); }
  static async sendSignalAlert(sig) { return sendSignalAlert(sig); }
  static async sendSignal(sig) { return sendSignalAlert(sig); }
  static async broadcastSignal(sig) { return sendSignalAlert(sig); }
  static async sendTrackerUpdateAlert(update) { return sendTrackerUpdateAlert(update); }
  static async sendDailyReport(report) { return sendDailyReport(report); }
  static async sendDailyPerformanceReport(report) { return sendDailyReport(report); }
  static async sendStatusMessage(msg) { return sendTelegramMessage(msg); }
  static async sendPeriodicStatusMessage(msg) { return sendTelegramMessage(msg); }
}

export default TelegramService;
