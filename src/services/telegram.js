/**
 * src/services/telegram.js
 * --------------------------------------------------------------------------------
 * Scalp Sniper Telegram Notification Engine (ESM + Native Fetch)
 * Fully compatible with src/index.js pipeline
 * --------------------------------------------------------------------------------
 */

export class TelegramService {
  constructor() {
    this.botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    this.chatId = process.env.TELEGRAM_CHAT_ID || '';
    this.apiBase = `https://api.telegram.org/bot${this.botToken}`;
    this.enabled = Boolean(this.botToken && this.chatId);

    if (!this.enabled) {
      console.warn('[Telegram] Bot token or chat ID missing. Telegram notifications disabled.');
    }
  }

  async sendMessage(htmlText) {
    if (!this.enabled) {
      console.log('[Telegram (Dry Run)]\n' + htmlText.replace(/<[^>]*>/g, ''));
      return false;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);

      const res = await fetch(`${this.apiBase}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        }),
        signal: controller.signal
      });

      clearTimeout(timer);

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        console.error(`[Telegram] API error: ${errData.description || res.statusText}`);
        return false;
      }
      return true;
    } catch (err) {
      console.error(`[Telegram] Error sending alert: ${err.message}`);
      return false;
    }
  }

  /**
   * CRITICAL METHOD called by src/index.js line 52:
   * await telegram.sendTrackerUpdateAlert(update);
   */
  async sendTrackerUpdateAlert(update) {
    if (!update) return false;

    // Direct signal or wrapped update object
    const sig = update.signal || update;
    const type = update.type || sig.status;

    switch (type) {
      case 'CLOSED_TP':
        return this.sendScalpTpAlert(sig);
      case 'CLOSED_SL':
        return this.sendScalpSlAlert(sig);
      case 'ENTRY_FILLED':
        return this.sendScalpEntryAlert(sig);
      case 'BTC_ADVERSE_SUSPENSION':
        return this.sendBtcSuspensionAlert(sig, update.btcState);
      case 'WHALE_POWER_CONFIRMED':
        return this.sendWhalePowerAlert(sig, update.btcState);
      case 'MISSED_ENTRY':
        return this.sendMissedEntryAlert(sig);
      case 'CLOSED_TIMEOUT':
        return this.sendScalpTimeoutAlert(sig);
      default:
        // Generic status update
        if (update.title && update.description) {
          const clean = (sig.symbol || '').replace('_', '/');
          return this.sendMessage(`🔔 <b>#${clean}</b>: ${update.title}\n${update.description}`);
        }
        return false;
    }
  }

  // 1. New Scalp Signal Alert
  async sendScalpSignal(signal) {
    const isLong = signal.type === 'LONG';
    const directionIcon = isLong ? '🟢' : '🔴';
    const directionTitle = isLong ? 'خرید (LONG)' : 'فروش (SHORT)';
    const cleanSymbol = signal.symbol.replace('_', '/');

    const msg = [
      `⚡️ <b>شکار نقدینگی اسکالپ ۱۵/۵ دقیقه</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol}`,
      `🔹 <b>جهت:</b> ${directionIcon} <b>${directionTitle}</b>`,
      `🔹 <b>تایم‌فریم تحلیل/ماشه:</b> ۱۵دقیقه / ۵دقیقه`,
      `🔹 <b>اهرم پیشنهادی:</b> 10x الی 20x`,
      ``,
      `🎯 <b>باکس ورود دقیق:</b>`,
      `<code>${signal.entryMin}</code> الی <code>${signal.entryMax}</code>`,
      ``,
      `🏁 <b>تارگت تک‌مرحله‌ای (خروج ۱۰۰٪ نقدینگی):</b>`,
      `<code>${signal.singleTp}</code> (+${signal.targetGainPercent}% خالص)`,
      `💰 <i>سود اهرمی معادل:</i> <b>+${(signal.targetGainPercent * 10).toFixed(1)}%</b> تا <b>+${(signal.targetGainPercent * 20).toFixed(1)}%</b>`,
      `📌 <i>نکته: تارگت دقیقاً در ۷۵٪ مسیر مقاومت/حمایت جهت فرانت‌ران قرار گرفته است.</i>`,
      ``,
      `🛑 <b>حد ضرر ساختاری (ابطال قاطع):</b>`,
      `<code>${signal.sl}</code> (-${signal.slPercent}%)`,
      `⚠️ <i>شکست این قیمت یعنی ابطال ساختار ۵ دقیقه؛ بدون کوچک‌ترین امیدواهی خارج شوید.</i>`,
      ``,
      `⚖️ <b>نسبت R/R:</b> <code>${signal.rrRatio}</code>`,
      `📊 <b>شاخص نقدینگی:</b> <code>${signal.whaleVolume}</code> USDT`,
      `⏰ <b>زمان صدور:</b> ${signal.timeFa}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🛡 <i>کندل‌های ۵ دقیقه بیت‌کوین به صورت زنده پایش می‌شوند.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  async sendSignal(signal) {
    return this.sendScalpSignal(signal);
  }

  // 2. Scalp Entry Filled Alert
  async sendScalpEntryAlert(signal) {
    const isLong = signal.type === 'LONG';
    const dirIcon = isLong ? '🟢' : '🔴';
    const cleanSymbol = signal.symbol.replace('_', '/');

    const msg = [
      `🎯 <b>اوردر شکارچی فعال شد (Filled)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${dirIcon} ${signal.type})`,
      `🔹 <b>نرخ فعال‌سازی:</b> <code>${signal.fillPrice}</code>`,
      `🔹 <b>تارگت خروج کامل:</b> <code>${signal.singleTp}</code>`,
      `🔹 <b>استاپ ابطال ساختار:</b> <code>${signal.sl}</code>`,
      `⏰ <b>زمان ورود:</b> ${signal.filledTimeFa || 'لحظاتی قبل'}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `💡 <b>استراتژی خروج:</b> به محض لمس تارگت، ۱۰۰٪ معامله به تتر نقد می‌شود.`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // 3. Scalp Single TP Hit Alert
  async sendScalpTpAlert(signal) {
    const cleanSymbol = signal.symbol.replace('_', '/');
    const pnl = signal.pnlPercent || 0;
    const lev10x = signal.leveragedGain || (pnl * 10).toFixed(1);
    const lev20x = (pnl * 20).toFixed(1);

    const msg = [
      `🏁 <b>اصابت تارگت و خروج ۱۰۰٪ به تتر (Cash-Out)</b> 💰`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${signal.type})`,
      `🔹 <b>نرخ خروج نهایی:</b> <code>${signal.exitPrice}</code>`,
      `📈 <b>حرکت خالص اسپات:</b> <b>+${pnl}%</b>`,
      `🔥 <b>سود اهرم 10x:</b> <code>+${lev10x}%</code>`,
      `🚀 <b>سود اهرم 20x:</b> <code>+${lev20x}%</code>`,
      `⏰ <b>زمان خروج:</b> ${signal.closedTimeFa || 'لحظاتی قبل'}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `✅ <i>پرونده این اسکالپ با موفقیت بسته شد. سود به طور کامل در کیف پول نقد شد.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // 4. Strict Structural SL Hit Alert
  async sendScalpSlAlert(signal) {
    const cleanSymbol = signal.symbol.replace('_', '/');
    const pnl = signal.pnlPercent || 0;
    const lev10x = signal.leveragedGain || (pnl * 10).toFixed(1);

    const msg = [
      `🛑 <b>حد ضرر ساختاری فعال شد (ابطال تحلیل)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${signal.type})`,
      `🔹 <b>نرخ خروج:</b> <code>${signal.exitPrice}</code>`,
      `📉 <b>ضرر اسپات:</b> <code>${pnl}%</code>`,
      `🔻 <b>افت اهرم 10x:</b> <code>${lev10x}%</code>`,
      `⏰ <b>زمان ابطال:</b> ${signal.closedTimeFa || 'لحظاتی قبل'}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🛡 <i>پایبندی به استاپ انضباطی، مانع از بین رفتن حساب شد. سرمایه برای شکار بعدی حفظ گردید.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // 5. Live BTC Adverse Suspension Alert
  async sendBtcSuspensionAlert(signal, btcState) {
    const cleanSymbol = signal.symbol.replace('_', '/');
    const btcChange = btcState?.changePercent || 0;

    const msg = [
      `⚠️ <b>هشدار تعلیق اسکالپ (حرکت تند مخالف در بیت‌کوین)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${signal.type})`,
      `🔻 <b>تغییر ۵ دقیقه BTC:</b> <code>${btcChange}%</code>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🚨 <b>دستورالعمل اضطراری:</b>`,
      `۱. استاپ را به نقطه ورود (<b>Break-Even</b>) منتقل کنید.`,
      `۲. در صورت ضعف در تابلوی معاملات، با سود جزئی یا سر‌به‌سر نقد شوید.`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // 6. Whale Power Confirmation Alert
  async sendWhalePowerAlert(signal, btcState) {
    const cleanSymbol = signal.symbol.replace('_', '/');
    const btcChange = btcState?.changePercent || 0;

    const msg = [
      `💪 <b>تایید قدرت نهنگ (استقلال از بیت‌کوین)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${signal.type})`,
      `🔹 <b>وضعیت BTC:</b> <code>${btcChange}%</code> (ضعیف / راکد)`,
      `🔹 <b>ساختار نماد:</b> خریداران ۵ دقیقه با قدرت کف را نگه داشته‌اند.`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `💎 <i>احتمال اصابت مستقیم تارگت فرانت‌ران بالاست. با آرامش همراهی کنید.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // 7. Missed Entry Alert
  async sendMissedEntryAlert(signal) {
    const cleanSymbol = signal.symbol.replace('_', '/');

    const msg = [
      `🚫 <b>فرار قیمت به تارگت بدون ورود (Missed Entry)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${signal.type})`,
      `🔹 <b>باکس ورود:</b> <code>${signal.entryMin}</code> - <code>${signal.entryMax}</code>`,
      `🔹 <b>تارگت:</b> <code>${signal.singleTp}</code>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `⛔️ <i>قیمت بدون پولبک مستقیماً به تارگت رسید. سیگنال لغو شد تا از ورود هیجانی جلوگیری شود.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // 8. Scalp Timeout Alert
  async sendScalpTimeoutAlert(signal) {
    const cleanSymbol = signal.symbol.replace('_', '/');
    const pnl = signal.pnlPercent || 0;

    const msg = [
      `⏳ <b>پایان مهلت زمانی اسکالپ (۳ ساعت رکود)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${cleanSymbol} (${signal.type})`,
      `🔹 <b>نرخ خروج:</b> <code>${signal.exitPrice}</code> (${pnl >= 0 ? '+' : ''}${pnl}%)`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `⏱ <i>معامله به دلیل رکود بسته شد تا مارجین آزاد شود.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  async sendDailyReport(report) {
    if (!report) return false;
    return this.sendMessage(`📊 <b>گزارش عملکرد دوره‌ای</b>\n${JSON.stringify(report, null, 2)}`);
  }

  async sendStatusMessage(msg) {
    if (!msg) return false;
    return this.sendMessage(`📡 <b>پیام سامانه:</b>\n${msg}`);
  }
}

export default TelegramService;
