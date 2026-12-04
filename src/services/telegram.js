/**
 * src/services/telegram.js
 * 
 * سرویس پیام‌رسان تلگرام مجهز به هوش نقدینگی نهنگ و اتاق فرمان بیت‌کوین
 * ارسال هشدارهای ورود چراغ‌خاموش، آپدیت‌های رادار لایو، گزارش ۱۵ دقیقه‌ای و کارنامه شبانه‌روزی
 */

const TELEGRAM_API_BASE = 'https://api.telegram.org/bot';

export class TelegramService {
  constructor() {
    this.token = process.env.TELEGRAM_BOT_TOKEN || '';
    this.chatId = process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHANNEL_ID || '';
    this.enabled = Boolean(this.token && this.chatId);

    if (!this.enabled) {
      console.warn('⚠️ TelegramService: Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID. Alerts disabled.');
    }
  }

  /**
   * متد ارسال درخواست به تلگرام با مکانیزم تلاش مجدد و مدیریت خطای شبکه
   */
  async sendMessage(htmlText, disablePreview = true) {
    if (!this.enabled) return null;

    const url = `${TELEGRAM_API_BASE}${this.token}/sendMessage`;
    const payload = {
      chat_id: this.chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: disablePreview
    };

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const data = await response.json();
        if (data.ok) {
          return data.result;
        }

        if (response.status === 429) {
          const retryAfter = (data.parameters?.retry_after || 3) * 1000;
          console.warn(`Telegram 429 Rate Limit. Retrying in ${retryAfter}ms...`);
          await new Promise(res => setTimeout(res, retryAfter));
          continue;
        }

        console.error('Telegram API error:', data.description);
        return null;
      } catch (err) {
        if (attempt === 3) {
          console.error(`Failed to dispatch Telegram message after 3 attempts: ${err.message}`);
          return null;
        }
        await new Promise(res => setTimeout(res, 1200 * attempt));
      }
    }
    return null;
  }

  formatPrice(num) {
    if (num === undefined || num === null || isNaN(num)) return '-';
    const n = Number(num);
    return n >= 100 ? n.toFixed(2) : (n >= 1 ? n.toFixed(4) : n.toFixed(6));
  }

  // =========================================================================
  // ۱. هشدار ورود جدید بر مبنای شکار نهنگ (New Institutional Entry Alert)
  // =========================================================================
  async sendNewSignalAlert(sig, btcRegime) {
    const isLong = sig.direction === 'LONG';
    const dirEmoji = isLong ? '🟢' : '🔴';
    const dirFa = isLong ? 'لانگ (شکار کف ناامیدی)' : 'شورت (تله طمع سقف)';
    
    const cmd = btcRegime?.commander;
    const btcPhaseFa = cmd?.phaseFa || btcRegime?.trend || 'رِنج خنثی';
    const btcFuelFa = cmd?.fuelFa || (cmd?.fuelDirection === 'SEEK_UP_LIQUIDITY' ? 'صعودی' : 'خنثی');
    
    const sync = sig.synchrony || {};
    const accel = sync.relativeAcceleration !== undefined ? sync.relativeAcceleration : 0;
    const accelSign = accel > 0 ? '+' : '';
    const beta = sync.beta || 1.0;
    const syncScore = sync.syncScore || sig.confidence || 85;

    const evidenceList = Array.isArray(sig.evidence) 
      ? sig.evidence.map(e => `▫️ <i>${e}</i>`).join('\n')
      : '▫️ <i>جاروب استاپ‌ها و واگرایی مثبت شتاب با بازارگردان</i>';

    const msg = [
      `🐋 <b>ردپای نهنگ کشف شد | ستاپ ورود چراغ‌خاموش</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> <code>#${sig.symbol}</code>`,
      `🧭 <b>جهت:</b> ${dirEmoji} <b>${dirFa}</b>`,
      `🎯 <b>کلک نهنگ:</b> ${sig.whaleTrap || 'ستاپ نقدینگی'}`,
      ``,
      `🎖️ <b>اتاق فرمان بیت‌کوین (کارگردان):</b>`,
      `• فاز BTC: <b>${btcPhaseFa}</b>`,
      `• سوخت نقدینگی: <b>${btcFuelFa}</b> | قیمت: <b>$${this.formatPrice(btcRegime?.price)}</b>`,
      ``,
      `⚡ <b>ماتریس همگامی و شتاب چرخش:</b>`,
      `• شتاب حرکت نسبت به BTC: <b>${accelSign}${accel}%</b>`,
      `• ضریب بتا (حساسیت): <b>${beta}x</b> | نمره جذب نهنگ: <b>${syncScore}/100</b>`,
      ``,
      `📌 <b>نقشه اجرایی و سطوح ساختاری:</b>`,
      `• قیمت ورود: <code>${this.formatPrice(sig.entryPrice)}</code>`,
      `• ابطال ساختار نهنگ (حد ضرر): <code>${this.formatPrice(sig.stopLoss)}</code>`,
      `• تارگت ۱ (استخر اول نقدینگی): <code>${this.formatPrice(sig.tp1)}</code>`,
      `• تارگت ۲ (استخر میانی): <code>${this.formatPrice(sig.tp2)}</code>`,
      `• تارگت ۳ (هدف اصلی موج): <code>${this.formatPrice(sig.tp3)}</code>`,
      `• نسبت سود به زیان (R:R): <b>1:${sig.riskRewardRatio || '2.2'}</b>`,
      ``,
      `🔍 <b>شواهد تسویه سفارشات خرد:</b>`,
      `${evidenceList}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🛡️ <i>سیگنال به صورت لایو تا لمس آخرین تارگت یا ابطال ساختاری رصد می‌شود.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // =========================================================================
  // ۲. گزارش‌های زنده پوزیشن‌ها (تارگت، سربه‌سر، رانر، پرواز، خروج)
  // =========================================================================
  async sendTrackerUpdateAlert(update) {
    const isLong = update.direction === 'LONG';
    const sym = update.symbol;

    let header = '🔔 <b>به‌روزرسانی موقعیت معاملاتی</b>';
    let body = '';

    switch (update.type) {
      case 'TP1_HIT':
        header = '🎯 <b>تارگت اول (استخر اول نقدینگی) لمس شد!</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code> (${isLong ? '🟢 لانگ' : '🔴 شورت'})`,
          `💰 قیمت تارگت: <code>${this.formatPrice(update.price)}</code>`,
          `🛡️ <b>اقدام خودکار موتور:</b> حد ضرر به نقطه ورود منتقل شد (ریسک کاملاً صفر شد).`,
          `📊 بخشی از حجم نقد شد و مابقی به سمت تارگت ۲ حرکت می‌کند.`
        ].join('\n');
        break;

      case 'TP2_HIT':
        header = '🔥 <b>تارگت دوم تسویه شد | فعال‌سازی تریلینگ رانر</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code>`,
          `💰 قیمت تسویه: <code>${this.formatPrice(update.price)}</code>`,
          `🏃 <b>موتور رانر:</b> استاپ سود شناور شد تا بیشترین سوخت از موج نهنگ دریافت شود.`
        ].join('\n');
        break;

      case 'TP3_HIT':
        header = '🏆 <b>تارگت نهایی (TP3) فتح شد!</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code>`,
          `💰 قیمت: <code>${this.formatPrice(update.price)}</code>`,
          `💎 کل تارگت‌های ساختاری لمس شدند. سود کسب‌شده: <b>${update.realizedR || '+3.5'}R</b>`
        ].join('\n');
        break;

      case 'RUNNER_TRAIL_UPDATE':
        header = '🏃 <b>قفل سود رانر در مسیر صعود</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code>`,
          `📈 استاپ سود شناور به <code>${this.formatPrice(update.newStop)}</code> منتقل شد.`,
          `💰 بیشینه سود ثبت‌شده مسیر: <b>+${update.maxProfitR || 0}R</b>`
        ].join('\n');
        break;

      case 'RISK_FREE_BE_EXIT':
        header = '🛡️ <b>خروج در نقطه سر‌به‌سر (بدون ضرر)</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code>`,
          `بازار پس از لمس تارگت ۱ برگشت و معامله بدون ۱ ریال ضرر با سود بخش اول بسته شد.`
        ].join('\n');
        break;

      case 'STOP_LOSS_HIT':
        header = '❌ <b>ابطال ساختار نهنگ (حد ضرر فعال شد)</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code> (${isLong ? '🟢 لانگ' : '🔴 شورت'})`,
          `خروج در قیمت: <code>${this.formatPrice(update.price)}</code>`,
          `بازدهی: <b>-1.0R</b> | سطح ساختاری شکسته شد و از بازار حفاظت شد.`
        ].join('\n');
        break;

      case 'MISSED_RUN':
      case 'MISSED_ENTRY_FULL_TARGET':
        header = '🕊️ <b>پرواز موفقیت‌آمیز بدون لمس ورود (Missed Run)</b>';
        body = [
          `🔹 نماد: <code>#${sym}</code>`,
          `قیمت بدون فعال‌سازی اردر ورود، مستقیماً به سمت تارگت‌ها پرواز کرد و به TP رسید!`,
          `✅ <b>سنجش کیفیت منطق نهنگ:</b> جهت‌یابی و خواندن دست بازارگردان ۱۰۰٪ درست بود.`
        ].join('\n');
        break;

      default:
        body = `نماد: <code>#${sym}</code> | وضعیت: ${update.message || update.type}`;
    }

    const msg = [
      header,
      `━━━━━━━━━━━━━━━━━━━━`,
      body,
      `━━━━━━━━━━━━━━━━━━━━`,
      `⏱️ <i>زمان: ${new Date().toLocaleTimeString('fa-IR')}</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // =========================================================================
  // ۳. پیام‌های وضعیت ۱۵ دقیقه‌ای رادار (Periodic Status Radar)
  // =========================================================================
  async sendSignalStatusAlert(snap) {
    const isLong = snap.direction === 'LONG';
    const pnl = snap.pnlPercent !== undefined ? snap.pnlPercent : 0;
    const pnlSign = pnl >= 0 ? '+' : '';
    const pnlEmoji = pnl >= 0 ? '🟢' : '🔴';

    const msg = [
      `⏱️ <b>رادار زنده پوزیشن‌های فعال (وضعیت ۱۵ دقیقه اخیر)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> <code>#${snap.symbol}</code> (${isLong ? '🟢 لانگ' : '🔴 شورت'})`,
      `📊 <b>سود/زیان شناور:</b> ${pnlEmoji} <b>${pnlSign}${pnl}%</b>`,
      `💵 قیمت لحظه‌ای: <code>${this.formatPrice(snap.lastPrice)}</code>`,
      `🎯 استخر نقدینگی بعدی: <code>${this.formatPrice(snap.nextTarget)}</code> (فاصله: ${snap.distancePercent}%)`,
      `🛡️ حد ضرر فعال: <code>${this.formatPrice(snap.currentStopLoss)}</code>`,
      `💎 بیشینه R ثبت‌شده مسیر: <b>${snap.maxProfitR || 0}R</b>`,
      ``,
      `👥 <b>وضعیت موتور:</b> ${snap.phaseLabel || 'در مسیر اهداف ساختاری'}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🌐 <i>مشاهده زنده در داشبورد وب‌سایت</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // =========================================================================
  // ۴. کارنامه شبانه‌روزی و گزارش عملکرد روزانه (Daily Institutional Diagnostic)
  // =========================================================================
  async sendDailyReport(report) {
    const totals = report.totals || { winRate: 0, totalR: 0, wins: 0, losses: 0, neutral: 0 };
    const rSign = totals.totalR > 0 ? '+' : '';

    const msg = [
      `📊 <b>کارنامه شبانه‌روزی موتور نهنگ و ضد دستکاری</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📅 تاریخ: <b>${report.dateFa || new Date().toLocaleDateString('fa-IR')}</b>`,
      ``,
      `🏆 <b>وین‌ریت معاملات بسته شده:</b> <b>${totals.winRate}%</b>`,
      `💰 <b>خالص بازدهی ساختاری:</b> <b>${rSign}${totals.totalR}R</b>`,
      `✅ معاملات موفق: <b>${totals.wins}</b>`,
      `❌ حد ضرر خورده: <b>${totals.losses}</b>`,
      `🛡️ خروج سر‌به‌سر / خنثی: <b>${totals.neutral || 0}</b>`,
      `🕊️ پروازهای موفق بدون ورود: <b>${report.missedRuns || 0}</b>`,
      ``,
      `🎖️ <b>ارزیابی هماهنگی با بیت‌کوین:</b>`,
      `بیشترین بازدهی در فازهای همراه با واگرایی شتاب و جمع‌آوری کف به دست آمده است.`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔗 <i>داشبورد گرافیکی و نمودارهای ۱۴ روزه در گیت‌هاب پیجز فعال است.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }

  // =========================================================================
  // ۵. خلاصه اسکن چرخه جاری (Scan Cycle Summary)
  // =========================================================================
  async sendScanSummary(scanReport) {
    const opps = scanReport.topOpportunities || [];
    if (!opps.length) return null;

    const btc = scanReport.btcRegime || {};
    const oppList = opps.map((o, idx) => {
      const isLong = o.direction === 'LONG';
      const dirIco = isLong ? '🟢' : '🔴';
      return `${idx + 1}. <code>#${o.symbol}</code> ${dirIco} R:R <b>1:${o.riskRewardRatio}</b> | شتاب: <b>+${o.synchrony?.relativeAcceleration || 0}%</b>`;
    }).join('\n');

    const msg = [
      `📡 <b>پایش نقدینگی چرخه جاری به پایان رسید</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🪙 وضعیت کارگردان (BTC): <b>${btc.phase || 'رِنج'}</b> (${btc.change6h > 0 ? '+' : ''}${btc.change6h}%)`,
      `🔍 جفت‌ارزهای بررسی‌شده: <b>${scanReport.scannedCount}</b>`,
      `⭐ ستاپ‌های منتخب هم‌جهت با نهنگ: <b>${opps.length}</b>`,
      ``,
      `${oppList}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `⚡ <i>معاملات واجد شرایط به صورت لحظه‌ای رصد خواهند شد.</i>`
    ].join('\n');

    return this.sendMessage(msg);
  }
}
