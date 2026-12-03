const TELEGRAM_API_URL = 'https://api.telegram.org';

function formatCleanPrice(val) {
  if (val === undefined || val === null || isNaN(val)) return '0';
  const num = Number(val);
  if (num >= 100) return num.toFixed(2);
  if (num >= 1) return num.toFixed(3);
  if (num >= 0.01) return num.toFixed(5);
  return num.toFixed(7);
}

const EXIT_REASON_FA = {
  STOP_LOSS: '❌ حد ضرر',
  RISK_FREE_BE_EXIT: '🛡️ سربه‌سر بعد تارگت ۱',
  RUNNER_TRAIL_EXIT: '🏃 خروج تریلینگ رانر',
  RUNNER_EXITED_AFTER_ALL_TARGETS: '🏆 اتمام همه تارگت‌ها + رانر',
  EXPIRED_STAGNANT: '⏳ راکد/منقضی',
  EXPIRED_NO_ENTRY: '⌛ بدون ورود (خنثی)',
  MISSED_ENTRY_FULL_TARGET: '🕊️ پرواز کامل بدون ورود',
  MISSED_ENTRY_REVERSED: '🕊️↩️ پرواز سپس برگشت',
  MISSED_ENTRY_LOSS: '❌ پرواز ناموفق (جهت اشتباه)',
  ENTRY_CONFIRMED: '✅ ورود تایید شد',
  TP1_HIT_RISK_FREE: '🛡️ تارگت ۱ / ریسک‌صفر',
  TP2_HIT_RUNNER_ACTIVATED: '🔥 تارگت ۲ / رانر',
  TP3_HIT_OVERSHOOT_RUNNER: '🚀 تارگت ۳ / فاز Overshoot',
  TRAILING_STOP_ADVANCED: '📈 تریلینگ استاپ',
  MISSED_RUN_TP1: '🕊️ پرواز تا تارگت ۱',
  MISSED_RUN_TP2: '🕊️ پرواز تا تارگت ۲'
};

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
      `▫️ <b>وضعیت BTC در لحظه سیگنال:</b> روند ${btcRegime.trend} (RSI: ${btcRegime.btc15mRsi}) — برای تحلیل روزانه ذخیره شد.`,
      ``,
      `💡 <i>استراتژی آرامش: به محض لمس تارگت ۱، حد ضرر به نقطه ورود منتقل شده و معامله ۱۰۰٪ بدون ریسک می‌شود. هر ۱۵ دقیقه گزارش وضعیت دریافت می‌کنید.</i>`
    ].join('\n');

    await this.sendRaw(msg, false);
  }

  // پیام وضعیت زمان‌بندی‌شده: چه کار کنیم و شرایط چگونه است
  async sendSignalStatusAlert(snap) {
    const isLong = snap.direction === 'LONG';
    const targetsDone = [snap.tp1Hit ? '۱ ✅' : '۱ ⬜', snap.tp2Hit ? '۲ ✅' : '۲ ⬜', snap.tp3Hit ? '۳ ✅' : '۳ ⬜'].join(' | ');

    const msg = [
      `🔔 <b>گزارش وضعیت زمان‌بندی‌شده</b>`,
      `📌 <b>ارز:</b> <code>${snap.symbol}</code> (${isLong ? '🟢 لانگ' : '🔴 شورت'})`,
      `🏷️ <b>فاز:</b> ${snap.phaseLabel}`,
      `💵 <b>قیمت فعلی:</b> <code>${formatCleanPrice(snap.lastPrice)}</code> (سود/ضرر لحظه‌ای: ${snap.pnlPercent > 0 ? '+' : ''}${snap.pnlPercent}%)`,
      `🎯 <b>تارگت بعدی:</b> <code>${formatCleanPrice(snap.nextTarget)}</code> (فاصله: ${snap.distancePercent}%)`,
      `🛡️ <b>استاپ فعلی:</b> <code>${formatCleanPrice(snap.currentStopLoss)}</code>`,
      `📈 <b>بیشترین سود رسیدن به:</b> ${snap.maxProfitR}R`,
      `🎯 <b>تارگت‌ها:</b> ${targetsDone}`,
      ``,
      `👥 <b>توصیه عملی:</b> ${snap.recommendation}`
    ].join('\n');

    await this.sendRaw(msg, false);
  }

  async sendTrackerUpdateAlert(update) {
    const { signal, event } = update;
    const isLong = signal.direction === 'LONG';
    const dirFa = isLong ? '🟢 لانگ' : '🔴 شورت';
    const base = `📌 <b>ارز:</b> <code>${signal.symbol}</code> (${dirFa})`;
    let title = '';
    let body = '';
    let silent = false;

    if (event === 'ENTRY_CONFIRMED') {
      title = '✅ <b>نقطه ورود لمس شد — پوزیشن فعال شد</b>';
      body = [
        base,
        `💵 ورود: <code>${formatCleanPrice(signal.entryPrice)}</code> | استاپ: <code>${formatCleanPrice(signal.currentStopLoss)}</code>`,
        `🧘 <i>استاپ ثابت می‌ماند؛ به محض لمس تارگت ۱ خبر ریسک‌صفر شدن را دریافت می‌کنید.</i>`
      ].join('\n');
    } else if (event === 'TP1_HIT_RISK_FREE') {
      title = '🛡️ <b>تارگت ۱ لمس شد -> معامله کاملاً ریسک‌صفر (Free-Risk) شد</b>';
      body = [
        base,
        `🔒 <b>حد ضرر به نقطه ورود منتقل شد:</b> <code>${formatCleanPrice(signal.currentStopLoss)}</code>`,
        `🧘 <i>اکنون با خیال کاملاً آسوده نظاره‌گر ادامه حرکت باشید!</i>`
      ].join('\n');
    } else if (event === 'TP2_HIT_RUNNER_ACTIVATED') {
      title = '🔥 <b>تارگت ۲ لمس شد -> قفل سود سنگین + فعال‌سازی رانر</b>';
      body = [
        base,
        `🏃 <b>۳۰٪ باقی‌مانده رانر است:</b> استاپ پشت کف/سقف‌های جدید بالا کشیده می‌شود تا تمام موج گرفته شود.`
      ].join('\n');
    } else if (event === 'TP3_HIT_OVERSHOOT_RUNNER') {
      title = '🚀 <b>تارگت ۳ هم زده شد — فاز Overshoot آغاز شد</b>';
      body = [
        base,
        `💰 <i>از اینجا هر حرکت فراتر از تارگت ۳ محاسبه و در گزارش نهایی (سود بیشینه R) درج می‌شود. خروج فقط با برگشت ساختاری.</i>`
      ].join('\n');
    } else if (event === 'TRAILING_STOP_ADVANCED') {
      title = '📈 <b>تریلینگ استاپ جلوتر رفت (قفل سود بیشتر)</b>';
      body = [
        base,
        `🔒 <b>استاپ جدید:</b> <code>${formatCleanPrice(signal.currentStopLoss)}</code> | بیشینه سود: ${signal.maxProfitR}R`
      ].join('\n');
      silent = true;
    } else if (event === 'RUNNER_TRAIL_EXIT' || event === 'RUNNER_EXITED_AFTER_ALL_TARGETS') {
      title = event === 'RUNNER_EXITED_AFTER_ALL_TARGETS'
        ? '🏆 <b>اتمام کامل همه تارگت‌ها + خروج رانر</b>'
        : '🏃 <b>خروج رانر با تریلینگ ساختاری</b>';
      body = [
        base,
        `💵 خروج: <code>${formatCleanPrice(signal.exitPrice)}</code> | بازدهی نهایی: <b>${signal.realizedR}R</b>`,
        `📈 <b>بیشینه سود مسیر (Overshoot محاسبه شد):</b> ${signal.maxProfitR}R`
      ].join('\n');
    } else if (event === 'RISK_FREE_BE_EXIT') {
      title = '👌 <b>خروج در نقطه سربه‌سر (بدون ضرر)</b>';
      body = [
        base,
        `معامله با سود ذخیره‌شده تارگت ۱ (${signal.realizedR}R) و بدون هیچ‌گونه ضرری بسته شد.`
      ].join('\n');
    } else if (event === 'STOP_LOSS') {
      title = '❌ <b>حد ضرر لمس شد</b>';
      body = [
        base,
        `خروج منضبط ساختاری با ضرر کنترل‌شده ${signal.slPercent}%.`
      ].join('\n');
    } else if (event === 'MISSED_RUN_TP1') {
      title = '🕊️ <b>پرواز: تارگت ۱ بدون لمس ورود لمس شد</b>';
      body = [
        base,
        `<i>قیمت بدون بازگشت به ورود در جهت سیگنال حرکت کرد؛ این سیگنال در آمار به عنوان «موفق بدون ورود» رصد می‌شود.</i>`
      ].join('\n');
      silent = true;
    } else if (event === 'MISSED_RUN_TP2') {
      title = '🕊️ <b>پرواز: تارگت ۲ نیز بدون ورود لمس شد</b>';
      body = [base].join('\n');
      silent = true;
    } else if (event === 'MISSED_ENTRY_FULL_TARGET') {
      title = '🏆 <b>پرواز کامل: بدون لمس ورود تا تارگت ۳ رفت</b>';
      body = [
        base,
        `✅ <b>این سیگنال سودآور محسوب می‌شود (+5R فرضی) و در آمار موفقیت ثبت گردید.</b>`
      ].join('\n');
    } else if (event === 'MISSED_ENTRY_REVERSED') {
      title = '🕊️↩️ <b>پرواز سپس برگشت تا ناحیه استاپ</b>';
      body = [
        base,
        `بازدهی فرضی ثبت‌شده: <b>${signal.realizedR}R</b>`
      ].join('\n');
    } else if (event === 'MISSED_ENTRY_LOSS') {
      title = '❌ <b>پرواز ناموفق: بدون لمس ورود، مستقیم به استاپ رفت</b>';
      body = [
        base,
        `<i>هیچ پوزیشنی باز نبود (بدون ضرر واقعی)؛ اما در آمار «ناموفق» شمرده شد تا منطق ارتقا یابد.</i>`
      ].join('\n');
    } else if (event === 'EXPIRED_NO_ENTRY') {
      title = '⌛ <b>ورود هرگز لمس نشد؛ سیگنال خنثی بسته شد</b>';
      body = [base].join('\n');
      silent = true;
    } else if (event === 'EXPIRED_STAGNANT') {
      title = '⏳ <b>معامله راکد بود و منقضی شد (بدون سود/ضرر)</b>';
      body = [base].join('\n');
      silent = true;
    }

    if (title && body) {
      await this.sendRaw(`${title}\n\n${body}`, silent);
    }
  }

  // گزارش روزانه عملکرد با تحلیل نفوذ بیت‌کوین
  async sendDailyReport(report) {
    const lossRate = (report.wins + report.losses)
      ? Number((100 - report.winRate).toFixed(1))
      : 0;

    const reasonLines = Object.entries(report.reasons || {})
      .map(([reason, count]) => `  ${EXIT_REASON_FA[reason] || reason}: ${count}`)
      .join('\n') || '  —';

    const btcLines = Object.entries(report.btc || {})
      .map(([trend, s]) => `  روند <b>${trend}</b>: ✅ ${s.wins} موفق / ❌ ${s.losses} ناموفق / ⚪ ${s.neutral} خنثی`)
      .join('\n') || '  —';

    const bestLine = report.bestSignal
      ? `${report.bestSignal.symbol} (${report.bestSignal.direction === 'LONG' ? 'لانگ' : 'شورت'}) +${report.bestSignal.realizedR}R`
      : '—';
    const worstLine = report.worstSignal
      ? `${report.worstSignal.symbol} (${report.worstSignal.direction === 'LONG' ? 'لانگ' : 'شورت'}) ${report.worstSignal.realizedR}R`
      : '—';

    const msg = [
      `📊 <b>گزارش عملکرد روزانه — ${report.date}</b>`,
      ``,
      `📥 سیگنال‌های بسته‌شده: <b>${report.total}</b>`,
      `✅ موفق: <b>${report.wins}</b> (${report.winRate}%)`,
      `❌ ناموفق: <b>${report.losses}</b> (${lossRate}%)`,
      `⚪ خنثی (بدون ورود/راکد): ${report.neutral}`,
      `💵 مجموع بازدهی: <b>${report.totalR > 0 ? '+' : ''}${report.totalR}R</b>`,
      ``,
      `🔍 <b>دلایل خروج:</b>`,
      reasonLines,
      ``,
      `🪙 <b>تحلیل نفوذ بیت‌کوین (شرایط لحظه صدور سیگنال):</b>`,
      btcLines,
      ``,
      `🥇 بهترین سیگنال: ${bestLine}`,
      `🥀 بدترین سیگنال: ${worstLine}`,
      ``,
      `💡 <i>برای ارتقای منطق: سیگنال‌های ناموفق (حد ضرر) را با روند BTC لحظه صدورشان مقایسه کنید؛ اگر اکثر شکست‌ها در یک رژیم خاص رخ داده، آن رژیم سخت‌گیرانه‌تر فیلتر می‌شود.</i>`
    ].join('\n');

    await this.sendRaw(msg, false);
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
