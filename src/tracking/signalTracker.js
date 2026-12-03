import fs from 'node:fs';
import path from 'node:path';
import { fetchCandles } from '../services/gate.js';

const TRACKER_FILE = path.resolve('data/active-signals.json');
const PERFORMANCE_FILE = path.resolve('data/performance-summary.json');
const DAILY_FILE = path.resolve('data/daily-performance.json');

const FIVE_MIN_MS = 5 * 60 * 1000;
const ENTRY_TOUCH_TOLERANCE = 0.0015;
const STATUS_INTERVAL_MS = 15 * 60 * 1000;
const PENDING_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const STAGNANT_TIMEOUT_MS = 16 * 60 * 60 * 1000;
const MAX_HISTORY = 500;
const MAX_DAILY_DAYS = 60;

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// کلید تاریخ به وقت تهران برای گزارش‌های روزانه
function tehranDateKey(timestamp = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(timestamp));
}

export class SignalTracker {
  constructor() {
    this.activeSignals = [];
    this.history = [];
    this.daily = {};
    this.dailyMeta = { lastReportDate: null };
    this.statusQueue = [];
    this.loadState();
    this.loadDaily();
  }

  loadState() {
    try {
      if (fs.existsSync(TRACKER_FILE)) {
        const data = JSON.parse(fs.readFileSync(TRACKER_FILE, 'utf8'));
        this.activeSignals = data.activeSignals || [];
        this.history = data.history || [];
      }
    } catch (e) {
      this.activeSignals = [];
      this.history = [];
    }
  }

  saveState() {
    try {
      ensureDir(TRACKER_FILE);
      fs.writeFileSync(
        TRACKER_FILE,
        JSON.stringify({ activeSignals: this.activeSignals, history: this.history.slice(-MAX_HISTORY) }, null, 2),
        'utf8'
      );
    } catch (e) {
      // نادیده گرفتن خطای ذخیره
    }
  }

  loadDaily() {
    try {
      if (fs.existsSync(DAILY_FILE)) {
        const data = JSON.parse(fs.readFileSync(DAILY_FILE, 'utf8'));
        this.daily = data.days || {};
        this.dailyMeta = data.meta || { lastReportDate: null };
      }
    } catch (e) {
      this.daily = {};
      this.dailyMeta = { lastReportDate: null };
    }
  }

  saveDaily() {
    try {
      ensureDir(DAILY_FILE);
      fs.writeFileSync(DAILY_FILE, JSON.stringify({ days: this.daily, meta: this.dailyMeta }, null, 2), 'utf8');
    } catch (e) {
      // نادیده گرفتن خطای ذخیره
    }
  }

  // محاسبه بازدهی بر حسب R (نسبت سود به ریسک اولیه)
  rMultiple(signal, price) {
    const risk = Math.abs(signal.entryPrice - signal.originalStopLoss);
    if (!risk || price === undefined || price === null || isNaN(price)) return 0;
    return signal.direction === 'LONG'
      ? (price - signal.entryPrice) / risk
      : (signal.entryPrice - price) / risk;
  }

  registerSignals(newSignals, btcRegime = null) {
    const added = [];
    for (const sig of newSignals) {
      const exists = this.activeSignals.some(s => s.symbol === sig.symbol && (s.status === 'OPEN' || s.status === 'PENDING_ENTRY'));
      if (!exists && sig.vipScore >= 4) {
        const btcSnap = sig.btcAtSignal || (btcRegime
          ? { trend: btcRegime.trend, change6h: btcRegime.change6h, btc15mRsi: btcRegime.btc15mRsi }
          : { trend: 'N/A', change6h: 0, btc15mRsi: 50 });

        const tracked = {
          id: `${sig.symbol}_${Date.now()}`,
          symbol: sig.symbol,
          direction: sig.direction,
          pattern: sig.pattern || 'MANIPULATION_CLEARED_REVERSAL',
          entryPrice: sig.entryPrice,
          originalStopLoss: sig.stopLoss,
          currentStopLoss: sig.stopLoss,
          tp1: sig.tp1,
          tp2: sig.tp2,
          tp3: sig.tp3,
          slPercent: sig.slPercent,
          volumeMultiplier: sig.volumeMultiplier,
          relativeBtc: sig.relativeBtc,
          vipScore: sig.vipScore,
          isCrownVip: sig.isCrownVip,
          explanation: sig.explanation,
          btcAtSignal: btcSnap,
          status: 'PENDING_ENTRY',
          entryTouched: false,
          missedEntry: false,
          tp1Hit: false,
          tp2Hit: false,
          tp3Hit: false,
          runnerMode: false,
          highestPrice: sig.entryPrice,
          lowestPrice: sig.entryPrice,
          lastPrice: sig.entryPrice,
          maxProfitR: 0,
          tpCheckSince: Date.now(),
          stopCheckSince: Date.now(),
          openedAt: Date.now(),
          entryConfirmedAt: null,
          closedAt: null,
          exitReason: null,
          exitPrice: null,
          realizedR: null,
          success: null,
          btcAtExit: null,
          lastStatusAt: Date.now(),
          lastUpdated: Date.now()
        };
        this.activeSignals.push(tracked);
        added.push(tracked);
      }
    }
    if (added.length) this.saveState();
    return added;
  }

  async updateLiveSignals(btcRegime = null) {
    const events = [];
    this.statusQueue = [];

    for (const signal of this.activeSignals) {
      if (signal.status === 'CLOSED') continue;

      try {
        const candles = await fetchCandles(signal.symbol, '5m', 12);
        if (!candles || !candles.length) continue;

        const lastCandle = candles[candles.length - 1];
        signal.lastPrice = lastCandle.close;
        signal.lastUpdated = Date.now();

        // فقط کندل‌های AFTER سیگنال/جابه‌جایی استاپ بررسی می‌شوند (رفع تریگر اشتباه تاریخی)
        const tpWindow = candles.filter(c => (c.time + FIVE_MIN_MS) > signal.tpCheckSince);
        const stopWindow = candles.filter(c => (c.time + FIVE_MIN_MS) > signal.stopCheckSince);

        if (tpWindow.length) {
          const tpHigh = Math.max(...tpWindow.map(c => c.high));
          const tpLow = Math.min(...tpWindow.map(c => c.low));
          const stopHigh = stopWindow.length ? Math.max(...stopWindow.map(c => c.high)) : tpHigh;
          const stopLow = stopWindow.length ? Math.min(...stopWindow.map(c => c.low)) : tpLow;

          signal.highestPrice = Math.max(signal.highestPrice, tpHigh);
          signal.lowestPrice = Math.min(signal.lowestPrice, tpLow);
          const bestExcursionPrice = signal.direction === 'LONG' ? signal.highestPrice : signal.lowestPrice;
          signal.maxProfitR = Number(Math.max(signal.maxProfitR, this.rMultiple(signal, bestExcursionPrice)).toFixed(2));

          if (signal.status === 'PENDING_ENTRY') {
            this.evaluatePendingEntry(signal, tpHigh, tpLow, events);
          }
          if (signal.status === 'OPEN') {
            this.evaluateOpenPosition(signal, tpHigh, tpLow, stopHigh, stopLow, lastCandle, events, btcRegime);
          }
        }

        // صف پیام‌های وضعیت زمان‌بندی‌شده (هر ۱۵ دقیقه برای هر سیگنال باز)
        const statusDue = Date.now() - signal.lastStatusAt >= STATUS_INTERVAL_MS;
        if (statusDue && (signal.status === 'OPEN' || signal.status === 'PENDING_ENTRY')) {
          signal.lastStatusAt = Date.now();
          this.statusQueue.push(this.buildStatusSnapshot(signal));
        }
      } catch (err) {
        // خطا در پایش یک نماد؛ ادامه با نماد بعدی
      }
    }

    // آرشیو سیگنال‌های بسته‌شده + ثبت آمار روزانه
    const closed = this.activeSignals.filter(s => s.status === 'CLOSED');
    if (closed.length) {
      for (const c of closed) this.recordDailyResult(c);
      this.history.push(...closed);
      if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);
      this.activeSignals = this.activeSignals.filter(s => s.status !== 'CLOSED');
      this.updatePerformanceSummary();
      this.saveState();
      this.saveDaily();
    } else {
      this.saveState();
    }

    return events;
  }

  // -------------------------------------------------------------
  // فاز ۱: در انتظار ورود یا «پرواز» (حرکت موفق بدون لمس ورود)
  // -------------------------------------------------------------
  evaluatePendingEntry(signal, tpHigh, tpLow, events) {
    const isLong = signal.direction === 'LONG';
    const touchLevel = isLong
      ? signal.entryPrice * (1 + ENTRY_TOUCH_TOLERANCE)
      : signal.entryPrice * (1 - ENTRY_TOUCH_TOLERANCE);
    const touched = isLong ? tpLow <= touchLevel : tpHigh >= touchLevel;

    // پیشروی تارگت‌ها بدون لمس ورود (پرواز) → برای سنجش کیفیت منطق، سودآور شمرده می‌شود
    if (!signal.tp1Hit && (isLong ? tpHigh >= signal.tp1 : tpLow <= signal.tp1)) {
      signal.tp1Hit = true;
      signal.missedEntry = true;
      events.push({ signal, event: 'MISSED_RUN_TP1' });
    }
    if (signal.tp1Hit && !signal.tp2Hit && (isLong ? tpHigh >= signal.tp2 : tpLow <= signal.tp2)) {
      signal.tp2Hit = true;
      events.push({ signal, event: 'MISSED_RUN_TP2' });
    }
    if (signal.tp2Hit && !signal.tp3Hit && (isLong ? tpHigh >= signal.tp3 : tpLow <= signal.tp3)) {
      signal.tp3Hit = true;
      this.closeSignal(signal, 'MISSED_ENTRY_FULL_TARGET', signal.tp3, 5.0, events);
      return;
    }

    // معکوس شدن تا ناحیه استاپ
    const invalidated = isLong ? tpLow <= signal.originalStopLoss : tpHigh >= signal.originalStopLoss;
    if (invalidated && signal.missedEntry) {
      const hypotheticalR = signal.tp2Hit ? 1.5 : 0.6;
      this.closeSignal(signal, 'MISSED_ENTRY_REVERSED', signal.originalStopLoss, hypotheticalR, events);
      return;
    }
    if (invalidated && !signal.missedEntry) {
      // بدون لمس ورود، مستقیم به استاپ رفت → جهت سیگنال اشتباه بود (ناموفق برای ارتقای منطق)
      this.closeSignal(signal, 'MISSED_ENTRY_LOSS', signal.originalStopLoss, -1.0, events);
      return;
    }

    // لمس نقطه ورود → تبدیل به پوزیشن واقعی
    if (touched) {
      signal.status = 'OPEN';
      signal.entryTouched = true;
      signal.entryConfirmedAt = Date.now();
      events.push({ signal, event: 'ENTRY_CONFIRMED' });
      return;
    }

    // انقضا در صورت بی‌تفاوتی کامل بازار
    if (Date.now() - signal.openedAt > PENDING_TIMEOUT_MS) {
      this.closeSignal(signal, 'EXPIRED_NO_ENTRY', signal.lastPrice, 0, events);
    }
  }

  // -------------------------------------------------------------
  // فاز ۲: پوزیشن باز (ریسک‌صفر، رانر و صید سود فراتر از تارگت ۳)
  // -------------------------------------------------------------
  evaluateOpenPosition(signal, tpHigh, tpLow, stopHigh, stopLow, lastCandle, events, btcRegime) {
    const isLong = signal.direction === 'LONG';

    // ۱. لمس استاپ فعلی (فقط کندل‌های بعد از آخرین جابه‌جایی استاپ)
    const stopHit = isLong ? stopLow <= signal.currentStopLoss : stopHigh >= signal.currentStopLoss;
    if (stopHit) {
      let realizedR;
      let reason;
      if (!signal.tp1Hit) {
        realizedR = -1.0;
        reason = 'STOP_LOSS';
      } else if (!signal.tp2Hit) {
        realizedR = 0.6; // ۴۰٪ پوزیشن در تارگت ۱ (۱.۵R) سیو شده
        reason = 'RISK_FREE_BE_EXIT';
      } else {
        // ۴۰٪ در TP1 + ۳۰٪ در TP2 + ۳۰٪ خروج واقعی رانر
        realizedR = 0.4 * 1.5 + 0.3 * 3.0 + 0.3 * this.rMultiple(signal, signal.currentStopLoss);
        reason = signal.tp3Hit ? 'RUNNER_EXITED_AFTER_ALL_TARGETS' : 'RUNNER_TRAIL_EXIT';
      }
      this.closeSignal(signal, reason, signal.currentStopLoss, realizedR, events, btcRegime);
      return;
    }

    // ۲. تارگت ۱ → ریسک صفر فوری
    if (!signal.tp1Hit && (isLong ? tpHigh >= signal.tp1 : tpLow <= signal.tp1)) {
      signal.tp1Hit = true;
      signal.currentStopLoss = isLong
        ? Number((signal.entryPrice * 1.001).toFixed(6))
        : Number((signal.entryPrice * 0.999).toFixed(6));
      signal.stopCheckSince = lastCandle.time + FIVE_MIN_MS + 1;
      events.push({ signal, event: 'TP1_HIT_RISK_FREE' });
    }

    // ۳. تارگت ۲ → فعال‌سازی رانر و قفل سود روی تارگت ۱
    if (signal.tp1Hit && !signal.tp2Hit && (isLong ? tpHigh >= signal.tp2 : tpLow <= signal.tp2)) {
      signal.tp2Hit = true;
      signal.runnerMode = true;
      signal.currentStopLoss = signal.tp1;
      signal.stopCheckSince = lastCandle.time + FIVE_MIN_MS + 1;
      events.push({ signal, event: 'TP2_HIT_RUNNER_ACTIVATED' });
    }

    // ۴. تارگت ۳ → ادامه رانر برای محاسبه سود فراتر (Overshoot)
    if (signal.tp2Hit && !signal.tp3Hit && (isLong ? tpHigh >= signal.tp3 : tpLow <= signal.tp3)) {
      signal.tp3Hit = true;
      events.push({ signal, event: 'TP3_HIT_OVERSHOOT_RUNNER' });
    }

    // ۵. تریلینگ ساختاری: استاپ پشت کف‌های بالاتر (لانگ) یا سقف‌های پایین‌تر (شورت)
    if (signal.runnerMode) {
      if (isLong) {
        const swing = Math.min(...tpWindow.slice(-3).map(c => c.low));
        if (swing > signal.currentStopLoss) {
          signal.currentStopLoss = Number(swing.toFixed(6));
          signal.stopCheckSince = lastCandle.time + FIVE_MIN_MS + 1;
          events.push({ signal, event: 'TRAILING_STOP_ADVANCED' });
        }
      } else {
        const swing = Math.max(...tpWindow.slice(-3).map(c => c.high));
        if (swing < signal.currentStopLoss) {
          signal.currentStopLoss = Number(swing.toFixed(6));
          signal.stopCheckSince = lastCandle.time + FIVE_MIN_MS + 1;
          events.push({ signal, event: 'TRAILING_STOP_ADVANCED' });
        }
      }
    }

    // ۶. منقضی شدن معامله راکد (بدون رسیدن به تارگت ۱ پس از ۱۶ ساعت)
    if (!signal.tp1Hit && Date.now() - signal.openedAt > STAGNANT_TIMEOUT_MS) {
      this.closeSignal(signal, 'EXPIRED_STAGNANT', signal.lastPrice, 0, events, btcRegime);
    }
  }

  closeSignal(signal, reason, exitPrice, realizedR, events, btcRegime = null) {
    signal.status = 'CLOSED';
    signal.exitPrice = Number(Number(exitPrice).toFixed(6));
    signal.exitReason = reason;
    signal.realizedR = Number(Number(realizedR).toFixed(2));
    signal.success = signal.realizedR > 0;
    signal.closedAt = Date.now();
    signal.btcAtExit = btcRegime
      ? { trend: btcRegime.trend, change6h: btcRegime.change6h, btc15mRsi: btcRegime.btc15mRsi }
      : null;
    events.push({ signal, event: reason });
  }

  // -------------------------------------------------------------
  // ثبت نتیجه در آمار روزانه (با ذخیره شرایط BTC زمان صدور سیگنال)
  // -------------------------------------------------------------
  recordDailyResult(signal) {
    const day = tehranDateKey(signal.closedAt || Date.now());
    if (!this.daily[day]) {
      this.daily[day] = { date: day, total: 0, wins: 0, losses: 0, neutral: 0, totalR: 0, reasons: {}, btc: {} };
    }
    const d = this.daily[day];
    const r = signal.realizedR || 0;

    d.total += 1;
    d.totalR = Number((d.totalR + r).toFixed(2));
    if (r > 0) d.wins += 1;
    else if (r < 0) d.losses += 1;
    else d.neutral += 1;

    d.reasons[signal.exitReason] = (d.reasons[signal.exitReason] || 0) + 1;

    const trend = (signal.btcAtSignal && signal.btcAtSignal.trend) || 'N/A';
    if (!d.btc[trend]) d.btc[trend] = { wins: 0, losses: 0, neutral: 0 };
    if (r > 0) d.btc[trend].wins += 1;
    else if (r < 0) d.btc[trend].losses += 1;
    else d.btc[trend].neutral += 1;

    // نگهداری حداکثر ۶۰ روز اخیر
    const keys = Object.keys(this.daily).sort();
    if (keys.length > MAX_DAILY_DAYS) {
      for (const k of keys.slice(0, keys.length - MAX_DAILY_DAYS)) delete this.daily[k];
    }
  }

  // گزارش روزانه: روز گذشته یک‌بار در شبانه‌روز ارسال می‌شود
  maybeGenerateDailyReport() {
    const today = tehranDateKey();
    if (this.dailyMeta.lastReportDate === today) return null;

    this.dailyMeta.lastReportDate = today;
    this.saveDaily();

    const pastDays = Object.keys(this.daily)
      .filter(d => d < today && this.daily[d].total > 0)
      .sort();
    if (!pastDays.length) return null;

    const dayKey = pastDays[pastDays.length - 1];
    const d = this.daily[dayKey];
    const decided = d.wins + d.losses;

    const dayCloses = this.history.filter(h => h.closedAt && tehranDateKey(h.closedAt) === dayKey);
    let best = null;
    let worst = null;
    for (const c of dayCloses) {
      if (!best || (c.realizedR || 0) > (best.realizedR || 0)) best = c;
      if (!worst || (c.realizedR || 0) < (worst.realizedR || 0)) worst = c;
    }

    return {
      date: dayKey,
      total: d.total,
      wins: d.wins,
      losses: d.losses,
      neutral: d.neutral,
      winRate: decided ? Number(((d.wins / decided) * 100).toFixed(1)) : 0,
      totalR: d.totalR,
      reasons: d.reasons,
      btc: d.btc,
      bestSignal: best ? { symbol: best.symbol, direction: best.direction, realizedR: best.realizedR, exitReason: best.exitReason } : null,
      worstSignal: worst ? { symbol: worst.symbol, direction: worst.direction, realizedR: worst.realizedR, exitReason: worst.exitReason } : null
    };
  }

  // اسنپ‌شات وضعیت برای پیام زمان‌بندی‌شده تلگرام
  buildStatusSnapshot(signal) {
    const isLong = signal.direction === 'LONG';
    const pnlPercent = isLong
      ? ((signal.lastPrice - signal.entryPrice) / signal.entryPrice) * 100
      : ((signal.entryPrice - signal.lastPrice) / signal.entryPrice) * 100;
    const nextTarget = !signal.tp1Hit ? signal.tp1 : (!signal.tp2Hit ? signal.tp2 : signal.tp3);
    const distancePercent = Math.abs((nextTarget - signal.lastPrice) / signal.lastPrice) * 100;

    let phase, phaseLabel, recommendation;
    if (signal.status === 'PENDING_ENTRY') {
      phase = 'PENDING_ENTRY';
      phaseLabel = signal.missedEntry ? 'پرواز (ورود لمس نشده اما حرکت در جهت سیگنال)' : 'در انتظار لمس نقطه ورود';
      recommendation = signal.missedEntry
        ? 'پوزیشنی باز نکنید؛ این سیگنال صرفاً برای سنجش کیفیت منطق رصد می‌شود.'
        : 'تا لمس ورود پوزیشنی باز نکنید و استاپ را جابه‌جا نکنید.';
    } else if (!signal.tp1Hit) {
      phase = 'WAITING_TP1';
      phaseLabel = 'در مسیر تارگت ۱';
      recommendation = 'نگه‌داری کامل؛ استاپ ثابت می‌ماند و تا لمس تارگت ۱ هیچ تغییری انجام ندهید.';
    } else if (!signal.tp2Hit) {
      phase = 'RISK_FREE';
      phaseLabel = 'ریسک‌صفر (استاپ روی نقطه ورود)';
      recommendation = '۴۰٪ سود در تارگت ۱ سیو شد؛ استاپ روی ورود است. باقی پوزیشن بدون ریسک نگه داشته شود.';
    } else if (!signal.tp3Hit) {
      phase = 'RUNNER';
      phaseLabel = 'رانر فعال (سود تارگت ۲ قفل شد)';
      recommendation = '۳۰٪ باقی‌مانده رانر است؛ استاپ متحرک پشت کف/سقف‌های جدید. تا برگشت ساختاری خارج نشوید.';
    } else {
      phase = 'OVERSHOOT';
      phaseLabel = 'فراتر از تارگت ۳ (صید موج کامل)';
      recommendation = 'همه تارگت‌ها زده شده؛ سود فراتر محاسبه می‌شود. فقط با برگشت ساختاری یا استاپ متحرک خارج شوید.';
    }

    return {
      symbol: signal.symbol,
      direction: signal.direction,
      status: signal.status,
      phase,
      phaseLabel,
      recommendation,
      lastPrice: signal.lastPrice,
      entryPrice: signal.entryPrice,
      currentStopLoss: signal.currentStopLoss,
      pnlPercent: Number(pnlPercent.toFixed(2)),
      nextTarget,
      distancePercent: Number(distancePercent.toFixed(2)),
      tp1Hit: signal.tp1Hit,
      tp2Hit: signal.tp2Hit,
      tp3Hit: signal.tp3Hit,
      maxProfitR: signal.maxProfitR,
      missedEntry: signal.missedEntry
    };
  }

  consumeStatusMessages() {
    const queue = this.statusQueue.slice(0, 3);
    this.statusQueue = [];
    return queue;
  }

  // خروجی کامل برای وب‌سایت (لیست فعال ماندگار + بسته‌شده‌ها + آمار روزانه)
  getWebExport() {
    const activeSignals = this.activeSignals.map(s => this.enrichActive(s));

    const closedSignals = this.history.slice(-15).reverse().map(s => ({
      symbol: s.symbol,
      direction: s.direction,
      entryPrice: s.entryPrice,
      exitPrice: s.exitPrice,
      originalStopLoss: s.originalStopLoss,
      exitReason: s.exitReason,
      realizedR: s.realizedR,
      success: s.success,
      tp1Hit: s.tp1Hit,
      tp2Hit: s.tp2Hit,
      tp3Hit: s.tp3Hit,
      maxProfitR: s.maxProfitR,
      slPercent: s.slPercent,
      vipScore: s.vipScore,
      missedEntry: s.missedEntry,
      btcAtSignal: s.btcAtSignal,
      closedAt: s.closedAt
    }));

    const dailyPerformance = Object.values(this.daily)
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-14)
      .map(d => ({
        date: d.date,
        total: d.total,
        wins: d.wins,
        losses: d.losses,
        neutral: d.neutral,
        winRate: (d.wins + d.losses) ? Number(((d.wins / (d.wins + d.losses)) * 100).toFixed(1)) : 0,
        totalR: d.totalR
      }));

    const wins = this.history.filter(h => (h.realizedR || 0) > 0).length;
    const losses = this.history.filter(h => (h.realizedR || 0) < 0).length;
    const totalR = Number(this.history.reduce((sum, h) => sum + (h.realizedR || 0), 0).toFixed(2));

    return {
      activeSignals,
      closedSignals,
      dailyPerformance,
      totals: {
        wins,
        losses,
        neutral: this.history.length - wins - losses,
        winRate: (wins + losses) ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0,
        totalR
      }
    };
  }

  enrichActive(signal) {
    const snap = this.buildStatusSnapshot(signal);
    return {
      id: signal.id,
      symbol: signal.symbol,
      direction: signal.direction,
      pattern: signal.pattern,
      entryPrice: signal.entryPrice,
      originalStopLoss: signal.originalStopLoss,
      currentStopLoss: signal.currentStopLoss,
      tp1: signal.tp1,
      tp2: signal.tp2,
      tp3: signal.tp3,
      slPercent: signal.slPercent,
      volumeMultiplier: signal.volumeMultiplier,
      relativeBtc: signal.relativeBtc,
      vipScore: signal.vipScore,
      isCrownVip: signal.isCrownVip,
      btcAtSignal: signal.btcAtSignal,
      lastPrice: signal.lastPrice,
      pnlPercent: snap.pnlPercent,
      phase: snap.phase,
      phaseLabel: snap.phaseLabel,
      recommendation: snap.recommendation,
      nextTarget: snap.nextTarget,
      distancePercent: snap.distancePercent,
      tp1Hit: signal.tp1Hit,
      tp2Hit: signal.tp2Hit,
      tp3Hit: signal.tp3Hit,
      missedEntry: signal.missedEntry,
      maxProfitR: signal.maxProfitR,
      openedAt: signal.openedAt
    };
  }

  updatePerformanceSummary() {
    try {
      const total = this.history.length;
      if (!total) return;

      const wins = this.history.filter(h => (h.realizedR || 0) > 0).length;
      const losses = this.history.filter(h => (h.realizedR || 0) < 0).length;
      const be = this.history.filter(h => (h.realizedR || 0) === 0).length;
      const decided = wins + losses;
      const totalR = Number(this.history.reduce((sum, h) => sum + (h.realizedR || 0), 0).toFixed(2));

      const summary = {
        totalSignals: total,
        wins,
        losses,
        breakEvens: be,
        winRate: decided ? Number(((wins / decided) * 100).toFixed(1)) : 0,
        totalR,
        activeCount: this.activeSignals.length,
        updatedAt: Date.now()
      };

      ensureDir(PERFORMANCE_FILE);
      fs.writeFileSync(PERFORMANCE_FILE, JSON.stringify(summary, null, 2), 'utf8');
    } catch (e) {
      // نادیده گرفتن خطای آمار
    }
  }

  getActiveSignals() {
    return this.activeSignals;
  }

  getRecentHistory() {
    return this.history.slice(-50);
  }
}
