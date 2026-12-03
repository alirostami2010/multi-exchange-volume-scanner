const TELEGRAM_API_URL = 'https://api.telegram.org';

function formatCleanPrice(val) {
  if (val === undefined || val === null || isNaN(val)) return '0';
  const num = Number(val);
  if (num >= 100) return num.toFixed(2);
  if (num >= 1) return num.toFixed(3);
  if (num >= 0.01) return num.toFixed(5);
  return num.toFixed(7);
}

async function fetchWithRetry(url, options = {}, retries = 3, backoff = 2000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(35000)
      });
      if (!res.ok) {
        throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
      }
      return await res.json();
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, backoff * attempt));
    }
  }
}

export class TelegramService {
  constructor() {
    this.token = process.env.TELEGRAM_BOT_TOKEN;
    this.chatId = process.env.TELEGRAM_CHAT_ID;
    this.enabled = Boolean(this.token && this.chatId);
  }

  async sendRaw(text, silent = false) {
    if (!this.enabled) return;
    const url = `${TELEGRAM_API_URL}/bot${this.token}/sendMessage`;
    const payload = {
      chat_id: this.chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      disable_notification: silent
    };

    try {
      await fetchWithRetry(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (err) {
      console.error('Telegram dispatch failed:', err.message);
    }
  }

  async sendNewSignalAlert(sig, btcRegime) {
    const isLong = sig.direction === 'LONG';
    const icon = isLong ? '🟢 <b>سیگنال ورود لانگ (کف ساختاری)</b>' : '🔴 <b>سیگنال ورود شورت (سقف ساختاری)</b>';
    const crownBadge = sig.isCrownVip ? '👑 <b>VIP الماس (امتیاز ۵/۵)</b>' : '⭐ <b>VIP نقره‌ای (امتیاز ۴/۵)</b>';

    const stopLossVal = sig.stopLoss || sig.currentStopLoss;
    const volMul = sig.volumeMultiplier || '2.0';

    const msg = [
      `${crownBadge}`,
      `${icon}`,
      `📌 <b>ارز:</b> <code>${sig.symbol}</code>`,
      `💵 <b>قیمت ورود:</b> <code>${formatCleanPrice(sig.entryPrice)}</code>`,
      `🛡️ <b>حد ضرر مطمئن:</b> <code>${formatCleanPrice(stopLossVal)}</code> (فاصله: ${sig.slPercent}%)`,
      ``,
      `🎯 <b>تارگت اول (ریسک صفر فوری):</b> <code>${formatCleanPrice(sig.tp1)}</code>`,
      `🎯 <b>تارگت دوم (ذخیره سود عالی):</b> <code>${formatCleanPrice(sig.tp2)}</code>`,
      `🚀 <b>تارگت سوم (فاز رانر روند):</b> <code>${formatCleanPrice(sig.tp3)}</code>`,
      ``,
      `<b>چرا این موقعیت کم‌ریسک و مطمئن است؟</b>`,
      `▫️ <b>پاکسازی کلک‌ها:</b> استاپ‌های خرد جمع‌آوری شد و تله تایید گردید.`,
      `▫️ <b>شتاب خروج:</b> حجم ۵ دقیقه ${volMul}x برابر میانگین منفجر شد.`,
      `▫️ <b>سپر بیت‌کوین:</b> قدرت نسبی نسبت به BTC معادل ${sig.relativeBtc}% است.`,
      `▫️ <b>وضعیت BTC:</b> روند ${btcRegime.trend} (RSI: ${btcRegime.btc15mRsi})`,
      ``,
      `💡 <i>استراتژی آرامش: به محض لمس تارگت ۱، حد ضرر به نقطه ورود منتقل شده و معامله ۱۰۰٪ بدون ریسک می‌شود.</i>`
    ].join('\n');

    await this.sendRaw(msg, false);
  }

  async sendTrackerUpdateAlert(update) {
    const { signal, event } = update;
    let title = '';
    let body = '';

    if (event === 'TP1_HIT_RISK_FREE') {
      title = '🛡️ <b>تارگت ۱ لمس شد -> معامله کاملاً ریسک‌صفر (Free-Risk) شد</b>';
      body = [
        `📌 <b>ارز:</b> <code>${signal.symbol}</code> (${signal.direction})`,
        `💵 <b>سود مرحله اول کسب شد و ۴۰٪ پوزیشن سیو گردید.</b>`,
        `🔒 <b>حد ضرر جدید:</b> به نقطه ورود منتقل شد (<code>${formatCleanPrice(signal.currentStopLoss)}</code>).`,
        `🧘 <i>اکنون با خیال کاملاً آسوده نظاره‌گر ادامه حرکت باشید!</i>`
      ].join('\n');
    } else if (event === 'TP2_HIT_RUNNER_ACTIVATED') {
      title = '🔥 <b>تارگت ۲ لمس شد -> قفل سود سنگین + فعال‌سازی رانر</b>';
      body = [
        `📌 <b>ارز:</b> <code>${signal.symbol}</code>`,
        `💰 <b>۷۰٪ کل سود تا اینجا ذخیره شد.</b>`,
        `🏃 <b>حالت رانر فعال گردید:</b> ۳۰٪ باقی‌مانده باز می‌ماند و حد ضرر پشت کف/سقف‌های جدید بالا کشیده می‌شود تا تمام موج گرفته شود.`
      ].join('\n');
    } else if (event === 'TRAILING_STOP_ADVANCED') {
      title = '📈 <b>تریلینگ استاپ صعودی (قفل سود بیشتر)</b>';
      body = [
        `📌 <b>ارز:</b> <code>${signal.symbol}</code>`,
        `🔒 <b>حد ضرر دنبال‌کننده به <code>${formatCleanPrice(signal.currentStopLoss)}</code> آپدیت شد.</b>`
      ].join('\n');
    } else if (event === 'RISK_FREE_BE_EXIT') {
      title = '👌 <b>خروج در نقطه سربه‌سر (بدون ضرر)</b>';
      body = [
        `📌 <b>ارز:</b> <code>${signal.symbol}</code>`,
        `معامله با سود ذخیره‌شده تارگت ۱ و بدون هیچ‌گونه ضرری بسته شد.`
      ].join('\n');
    } else if (event === 'STOP_LOSS') {
      title = '❌ <b>حد ضرر لمس شد</b>';
      body = [
        `📌 <b>ارز:</b> <code>${signal.symbol}</code>`,
        `خروج منضبط ساختاری با ضرر کنترل‌شده ${signal.slPercent}%.`
      ].join('\n');
    }

    if (title && body) {
      await this.sendRaw(`${title}\n\n${body}`, false);
    }
  }

  async sendScanSummary(report) {
    const msg = [
      `📡 <b>گزارش اسکن پیوسته بازار فیوچرز</b>`,
      `⏱️ مدت زمان: ${(report.durationMs / 1000).toFixed(1)} ثانیه`,
      `🔍 نمادهای بررسی شده: ${report.scannedCount}`,
      `🌐 وضعیت رژیم BTC: ${report.btcRegime.trend} (تغییر ۶ساعته: ${report.btcRegime.change6h}%)`,
      `✨ سیگنال‌های واجد شرایط آرامش: <b>${report.signalsCount}</b>`
    ].join('\n');

    await this.sendRaw(msg, false);
  }
}
