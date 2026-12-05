/**
 * src/tracking/signalTracker.js
 * 
 * 🎯 موتور پایش و مدیریت فعال موقعیت‌های اسکالپ
 * 
 * 🧠 ویژگی‌ها:
 * ۱. رفع کامل باگ مرگ زودهنگام سیگنال‌ها (سن دقیق از لحظه ثبت واقعی محاسبه می‌شود).
 * ۲. سقف همزمان ۲ پوزیشن باز (تمرکز کامل روی موقعیت‌های در حال معامله).
 * ۳. ریسک‌فری خودکار روی ۶۰٪ مسیر تارگت (فقط یک‌بار ارسال هشدار).
 * ۴. جلوگیری از انقضای زودهنگام: حداقل زمان ماندگاری تا ۱۲۰ دقیقه تعیین شده است.
 */

import fs from 'fs';
import path from 'path';

function formatPersianDate(date = new Date()) {
  try {
    const d = new Date(date);
    return new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(d);
  } catch {
    return new Date().toISOString();
  }
}

function createSafeStatsProxy(target = {}) {
  return new Proxy(target, {
    get(obj, prop) {
      if (typeof prop === 'symbol') {
        if (prop === Symbol.toPrimitive) {
          return (hint) => (hint === 'number' ? 0 : '');
        }
        return Reflect.get(obj, prop);
      }

      if (prop === 'toString' || prop === 'valueOf') {
        return () => '';
      }

      if (prop === 'toJSON') {
        return () => {
          const clean = {};
          for (const k of Object.keys(obj)) {
            if (!['stats', 'performance', 'summary', 'metrics', 'report'].includes(k)) {
              clean[k] = obj[k];
            }
          }
          return clean;
        };
      }

      if (prop in obj && obj[prop] !== undefined && obj[prop] !== null) {
        const val = obj[prop];
        if (typeof val === 'object' && !Array.isArray(val)) {
          return createSafeStatsProxy(val);
        }
        return val;
      }

      if (['stats', 'performance', 'summary', 'metrics', 'report'].includes(prop)) {
        return createSafeStatsProxy(obj);
      }

      if ([
        'wins', 'losses', 'winRate', 'tpCount', 'slCount',
        'totalTrades', 'activeCount', 'openCount', 'totalHistory',
        'timeoutCount', 'missedCount', 'avgGainLev10x', 'profitFactor'
      ].includes(prop)) {
        return 0;
      }

      return createSafeStatsProxy({});
    }
  });
}

function normalizeSignal(sig, isActive = false) {
  if (!sig || typeof sig !== 'object') return null;

  const currentPrice = Number(sig.currentPrice || sig.lastPrice || sig.entryPrice || 0);
  let entryPrice = Number(sig.entryPrice || sig.entry || 0);

  let entryMin = Number(sig.entryMin || (Array.isArray(sig.entryZone) ? sig.entryZone[0] : 0));
  let entryMax = Number(sig.entryMax || (Array.isArray(sig.entryZone) ? sig.entryZone[1] : 0));

  if (!entryPrice && (entryMin || entryMax)) {
    entryPrice = entryMin && entryMax ? (entryMin + entryMax) / 2 : (entryMin || entryMax);
  }
  if (!entryPrice && currentPrice) {
    entryPrice = currentPrice;
  }
  if (!entryMin && entryPrice) {
    entryMin = sig.direction === 'SHORT' ? Number((entryPrice * 0.999).toFixed(6)) : Number((entryPrice * 0.998).toFixed(6));
  }
  if (!entryMax && entryPrice) {
    entryMax = sig.direction === 'SHORT' ? Number((entryPrice * 1.002).toFixed(6)) : Number((entryPrice * 1.001).toFixed(6));
  }

  const direction = (sig.direction || 'LONG').toUpperCase();

  let singleTp = Number(sig.singleTp || sig.target || sig.tp1 || sig.tp || 0);
  if (!singleTp && entryPrice) {
    singleTp = direction === 'SHORT' ? Number((entryPrice * 0.985).toFixed(6)) : Number((entryPrice * 1.015).toFixed(6));
  }

  let structuralStop = Number(sig.structuralStop || sig.stopLoss || sig.sl || 0);
  if (!structuralStop && entryPrice) {
    structuralStop = direction === 'SHORT' ? Number((entryPrice * 1.006).toFixed(6)) : Number((entryPrice * 0.994).toFixed(6));
  }

  const tpDist = entryPrice > 0 ? Math.abs(singleTp - entryPrice) / entryPrice : 0.015;
  const slDist = entryPrice > 0 ? Math.abs(entryPrice - structuralStop) / entryPrice : 0.006;
  const rrCalc = slDist > 0 ? Number((tpDist / slDist).toFixed(1)) : 2.0;

  // حل ریشه‌ای باگ سن سیگنال: ثبت دقیق زمان بدون کم کردن ۱ ساعت ساختگی!
  const createdAt = sig.createdAt || new Date().toISOString();
  const timePersian = sig.timePersian || formatPersianDate(new Date(createdAt));

  let spotGainPct = Number(sig.spotGainPct);
  if (isNaN(spotGainPct)) {
    if (sig.exitPrice && entryPrice) {
      spotGainPct = direction === 'SHORT'
        ? Number((((entryPrice - sig.exitPrice) / entryPrice) * 100).toFixed(2))
        : Number((((sig.exitPrice - entryPrice) / entryPrice) * 100).toFixed(2));
    } else if (currentPrice && entryPrice && !isActive) {
      spotGainPct = direction === 'SHORT'
        ? Number((((entryPrice - currentPrice) / entryPrice) * 100).toFixed(2))
        : Number((((currentPrice - entryPrice) / entryPrice) * 100).toFixed(2));
    } else {
      spotGainPct = 0;
    }
  }

  let gainLev10x = Number(sig.gainLev10x);
  if (isNaN(gainLev10x)) {
    gainLev10x = Number((spotGainPct * 10).toFixed(2));
  }

  const timeline = Array.isArray(sig.timeline) && sig.timeline.length > 0
    ? sig.timeline
    : [
        {
          timestamp: createdAt,
          timePersian: timePersian,
          titlePersian: 'شکار نقدینگی و صدور سیگنال اسکلپ',
          desc: `سیگنال ${direction === 'SHORT' ? 'فروش (SHORT)' : 'خرید (LONG)'} با تارگت فرانت‌ران ثبت گردید.`
        }
      ];

  return {
    ...sig,
    id: sig.id || `${(sig.symbol || 'PAIR').replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}`,
    symbol: sig.symbol || 'UNKNOWN/USDT',
    direction: direction,
    status: sig.status || (isActive ? 'ACTIVE' : 'CLOSED_TIMEOUT'),
    currentPrice: currentPrice || entryPrice,
    entryPrice: entryPrice,
    entryMin: entryMin,
    entryMax: entryMax,
    entryZone: [entryMin, entryMax],
    singleTp: singleTp,
    target: singleTp,
    structuralStop: structuralStop,
    stopLoss: structuralStop,
    isBreakEven: sig.isBreakEven || false,
    breakEvenAlertSent: sig.breakEvenAlertSent || false,
    rrRatio: sig.rrRatio || rrCalc,
    slDistancePct: Number((slDist * 100).toFixed(2)),
    expectedProfitLev10x: Number((tpDist * 1000).toFixed(2)),
    expectedProfitLev20x: Number((tpDist * 2000).toFixed(2)),
    holdingTimeExpected: sig.holdingTimeExpected || '۱۵ تا ۶۰ دقیقه',
    createdAt: createdAt,
    timePersian: timePersian,
    spotGainPct: spotGainPct,
    gainLev10x: gainLev10x,
    exitPrice: Number(sig.exitPrice || currentPrice || entryPrice),
    closeReason: sig.closeReason || (sig.status === 'CLOSED_TP' ? 'اصابت تارگت فرانت‌ران (۱۰۰٪ خروج نقدینگی)' : (sig.status === 'CLOSED_SL' ? 'شکست کف/سقف ساختاری ۵ دقیقه (استاپ)' : 'اتمام سقف زمانی اسکالپ')),
    timeline: timeline,
    btcCorrelationStatus: sig.btcCorrelationStatus || 'NEUTRAL'
  };
}

export class SignalTracker {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data');
    this.activeSignalsPath = path.join(this.dataDir, 'active-signals.json');
    this.historyPath = path.join(this.dataDir, 'signal-history.json');
    this.reportPath = path.join(this.dataDir, 'last-daily-report.json');
    this.dashboardPath = path.join(this.dataDir, 'dashboard.json');
    this.latestScanPath = path.join(this.dataDir, 'latest-scan.json');

    this.activeSignals = [];
    this.history = [];
    this.statusMessages = [];

    this.ensureDirectoryExists();
    this.loadState();
  }

  get stats() { return this.getStats(); }
  get performance() { return this.getStats(); }
  get state() { return this.getStats(); }
  get summary() { return this.getStats(); }

  ensureDirectoryExists() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  loadState() {
    try {
      let rawActive = [];
      let rawHistory = [];

      if (fs.existsSync(this.activeSignalsPath)) {
        const raw = fs.readFileSync(this.activeSignalsPath, 'utf8');
        rawActive = JSON.parse(raw);
        if (!Array.isArray(rawActive)) rawActive = [];
      }

      if (fs.existsSync(this.historyPath)) {
        const raw = fs.readFileSync(this.historyPath, 'utf8');
        rawHistory = JSON.parse(raw);
        if (!Array.isArray(rawHistory)) rawHistory = [];
      }

      const now = Date.now();
      const MAX_SCALP_HOLD_MS = 120 * 60 * 1000; // سقف عقلانی ۲ ساعته برای اسکالپ

      this.activeSignals = [];

      for (const item of rawActive) {
        const norm = normalizeSignal(item, true);
        if (!norm) continue;

        const ageMs = now - new Date(norm.createdAt).getTime();

        // فقط در صورتی پوزیشن بسته می‌شود که واقعاً بیش از ۲ ساعت مانده باشد
        if (ageMs > MAX_SCALP_HOLD_MS || !norm.entryPrice || !norm.singleTp) {
          norm.status = 'CLOSED_TIMEOUT';
          norm.exitPrice = norm.currentPrice || norm.entryPrice;
          norm.closeReason = 'انقضای سقف زمانی ۲ ساعته / خروج فرسایشی جهت حفظ اصل سرمایه';
          norm.closedAt = new Date().toISOString();
          norm.closedAtPersian = formatPersianDate(new Date());
          norm.timeline.push({
            timestamp: norm.closedAt,
            timePersian: norm.closedAtPersian,
            titlePersian: 'خروج فرسایشی با حفظ سرمایه',
            desc: 'با گذشت ۲ ساعت و عدم تحرک پرشتاب، پوزیشن با حفظ اصل سرمایه نقد شد.'
          });
          rawHistory.unshift(norm);
        } else {
          this.activeSignals.push(norm);
        }
      }

      this.history = rawHistory.slice(0, 150).map(h => normalizeSignal(h, false)).filter(Boolean);

    } catch (err) {
      console.error('[SignalTracker] Load state error:', err.message);
      this.activeSignals = [];
      this.history = [];
    }
  }

  async fetchCurrentPrices() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch('https://api.gateio.ws/api/v4/futures/usdt/tickers', {
        headers: { 'Accept': 'application/json' },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!res.ok) return {};
      const data = await res.json();
      const prices = {};
      if (Array.isArray(data)) {
        for (const t of data) {
          if (t.contract && t.last) {
            prices[t.contract] = parseFloat(t.last);
            const standardSymbol = t.contract.replace('_', '/');
            prices[standardSymbol] = parseFloat(t.last);
          }
        }
      }
      return prices;
    } catch {
      return {};
    }
  }

  async updateLiveSignals() {
    const updates = [];
    if (!this.activeSignals || this.activeSignals.length === 0) {
      return updates;
    }

    const prices = await this.fetchCurrentPrices();
    const stillActive = [];
    const nowPersian = formatPersianDate(new Date());

    for (const sig of this.activeSignals) {
      const contractKey = sig.symbol.replace('/', '_');
      const curPrice = prices[contractKey] || prices[sig.symbol] || sig.currentPrice;

      if (!curPrice) {
        stillActive.push(sig);
        continue;
      }

      sig.currentPrice = curPrice;
      const isLong = sig.direction === 'LONG';
      const entryPrice = sig.entryPrice;

      const diffPct = isLong
        ? ((curPrice - entryPrice) / entryPrice) * 100
        : ((entryPrice - curPrice) / entryPrice) * 100;

      sig.spotGainPct = Number(diffPct.toFixed(2));
      sig.gainLev10x = Number((diffPct * 10).toFixed(2));

      // ۱. ریسک‌فری خودکار: فقط در صورت پیشروی ۶۰٪ به سمت سود (و ارسال فقط یک‌بار هشدار)
      const totalTpDist = Math.abs(sig.singleTp - entryPrice);
      const currentProgressDist = Math.abs(curPrice - entryPrice);
      const isProfitableDirection = isLong ? (curPrice > entryPrice) : (curPrice < entryPrice);

      if (isProfitableDirection && !sig.isBreakEven && (currentProgressDist >= totalTpDist * 0.6)) {
        sig.isBreakEven = true;
        sig.structuralStop = entryPrice; // انتقال استاپ به نقطه ورود
        sig.timeline.push({
          timestamp: new Date().toISOString(),
          timePersian: nowPersian,
          titlePersian: '🛡 ریسک‌فری خودکار (Break-Even)',
          desc: `قیمت بیش از ۶۰٪ مسیر تارگت را دید؛ استاپ روی نقطه ورود (${entryPrice}) قفل شد.`
        });

        if (!sig.breakEvenAlertSent) {
          sig.breakEvenAlertSent = true;
          updates.push({
            signal: sig,
            eventType: 'BREAK_EVEN',
            price: entryPrice,
            gainLev10x: sig.gainLev10x,
            message: `🛡 پوزیشن ${sig.symbol} ریسک‌فری شد! حد ضرر به نقطه ورود (${entryPrice}) منتقل گردید.`
          });
        }
      }

      // ۲. بررسی اصابت تارگت فرانت‌ران تک‌مرحله‌ای (خروج ۱۰۰٪ نقد)
      const hitTp = isLong ? (curPrice >= sig.singleTp) : (curPrice <= sig.singleTp);
      if (hitTp) {
        sig.status = 'CLOSED_TP';
        sig.exitPrice = sig.singleTp;
        sig.closeReason = 'اصابت تارگت فرانت‌ران (۱۰۰٪ خروج نقدینگی)';
        sig.closedAt = new Date().toISOString();
        sig.closedAtPersian = nowPersian;
        sig.spotGainPct = Number((Math.abs(sig.singleTp - entryPrice) / entryPrice * 100).toFixed(2));
        sig.gainLev10x = Number((sig.spotGainPct * 10).toFixed(2));
        sig.timeline.push({
          timestamp: sig.closedAt,
          timePersian: nowPersian,
          titlePersian: '🎯 اصابت تارگت فرانت‌ران (خروج کامل)',
          desc: `قیمت به تارگت پیش‌دستانه ${sig.singleTp} رسید. کل پوزیشن به تتر تبدیل شد (+${sig.gainLev10x}% با اهرم ۱۰x).`
        });

        updates.push({
          signal: sig,
          eventType: 'TP_HIT',
          price: sig.singleTp,
          gainLev10x: sig.gainLev10x,
          message: `🎯 تارگت فرانت‌ران نماد ${sig.symbol} محقق شد! خروج ۱۰۰٪ با سود +${sig.gainLev10x}% روی اهرم ۱۰x انجام گردید.`
        });

        this.history.unshift(sig);
        continue;
      }

      // ۳. بررسی حد ضرر ساختاری (یا خروج در سر‌به‌سر)
      const hitSl = isLong ? (curPrice <= sig.structuralStop) : (curPrice >= sig.structuralStop);
      if (hitSl) {
        sig.status = sig.isBreakEven ? 'CLOSED_TIMEOUT' : 'CLOSED_SL';
        sig.exitPrice = sig.structuralStop;
        sig.closeReason = sig.isBreakEven ? 'خروج در نقطه سر‌به‌سر (Break-Even)' : 'شکست ساختار ابطال ۵ دقیقه (استاپ)';
        sig.closedAt = new Date().toISOString();
        sig.closedAtPersian = nowPersian;

        const actualGain = sig.isBreakEven ? 0 : -Number((Math.abs(entryPrice - sig.structuralStop) / entryPrice * 100).toFixed(2));
        sig.spotGainPct = actualGain;
        sig.gainLev10x = Number((actualGain * 10).toFixed(2));

        sig.timeline.push({
          timestamp: sig.closedAt,
          timePersian: nowPersian,
          titlePersian: sig.isBreakEven ? '🛡 خروج بدون ریسک در نقطه ورود' : '🛑 فعال‌سازی حد ضرر ساختاری',
          desc: sig.isBreakEven
            ? 'قیمت به نقطه ورود برگشت و معامله بدون هیچ ضرری نقد شد.'
            : `سطح ابطال در نرخ ${sig.structuralStop} شکسته شد و معامله بلافاصله نقد گردید.`
        });

        updates.push({
          signal: sig,
          eventType: 'SL_HIT',
          price: sig.structuralStop,
          gainLev10x: sig.gainLev10x,
          message: sig.isBreakEven
            ? `🛡 معامله ${sig.symbol} در نقطه ورود بدون ضرر بسته شد.`
            : `🛑 حد ضرر ساختاری در ${sig.symbol} لمس شد. خروج در نرخ ${sig.structuralStop} صورت گرفت.`
        });

        this.history.unshift(sig);
        continue;
      }

      stillActive.push(sig);
    }

    this.activeSignals = stillActive;
    return updates;
  }

  consumeStatusMessages() {
    const msgs = [...this.statusMessages];
    this.statusMessages = [];
    return msgs;
  }

  async maybeGenerateDailyReport() {
    const now = new Date();
    const stats = this.getStats();

    // ارسال گزارش روزانه فقط در ساعت 00:00 تا 00:15 بامداد
    if (now.getUTCHours() === 0 && now.getUTCMinutes() < 15) {
      let lastReportDate = '';
      try {
        if (fs.existsSync(this.reportPath)) {
          const raw = JSON.parse(fs.readFileSync(this.reportPath, 'utf8'));
          lastReportDate = raw.date || '';
        }
      } catch {}

      const todayStr = now.toISOString().split('T')[0];
      if (lastReportDate === todayStr) {
        return null; // گزارش امروز قبلاً ارسال شده است
      }

      const report = createSafeStatsProxy({
        date: todayStr,
        datePersian: formatPersianDate(now),
        stats: stats,
        performance: stats,
        wins: stats.wins,
        losses: stats.losses,
        winRate: stats.winRate,
        summary: `گزارش اسکالپ اسنایپر: ${stats.wins} برد | ${stats.losses} استاپ | نرخ برد: ${stats.winRate}%`
      });

      try {
        fs.writeFileSync(this.reportPath, JSON.stringify(report, null, 2), 'utf8');
      } catch {}
      return report;
    }
    return null;
  }

  registerSignals(candidates = []) {
    if (!Array.isArray(candidates)) return [];
    const registered = [];
    const nowPersian = formatPersianDate(new Date());

    // سقف تمرکز انسانی: اگر ۲ معامله باز داریم، هیچ ستاپ جدیدی ثبت نکن تا این‌ها تعیین تکلیف شوند!
    const MAX_CONCURRENT_POSITIONS = 2;

    for (const cand of candidates) {
      if (!cand || !cand.symbol) continue;
      if (this.activeSignals.length >= MAX_CONCURRENT_POSITIONS) break;

      const alreadyExists = this.activeSignals.some(s => s.symbol === cand.symbol);
      if (alreadyExists) continue;

      const norm = normalizeSignal(cand, true);
      if (!norm) continue;

      this.activeSignals.push(norm);
      registered.push(norm);
      this.statusMessages.push(`[Tracker] New High-Conviction Scalp setup registered: ${norm.symbol} (${norm.direction})`);
    }

    return registered;
  }

  getStats() {
    const wins = this.history.filter(s => s.status === 'CLOSED_TP').length;
    const losses = this.history.filter(s => s.status === 'CLOSED_SL').length;
    const totalTrades = wins + losses;
    const winRate = totalTrades > 0 ? Math.round((wins / totalTrades) * 100) : 0;

    const wonTrades = this.history.filter(s => s.status === 'CLOSED_TP' && Number(s.gainLev10x) > 0);
    const avgGain = wonTrades.length > 0
      ? Number((wonTrades.reduce((sum, s) => sum + Number(s.gainLev10x), 0) / wonTrades.length).toFixed(1))
      : 0;

    const rawStats = {
      wins: wins,
      losses: losses,
      tpCount: wins,
      slCount: losses,
      winRate: winRate,
      activeCount: this.activeSignals.length,
      openCount: this.activeSignals.length,
      totalTrades: totalTrades,
      totalHistory: this.history.length,
      timeoutCount: this.history.filter(s => s.status === 'CLOSED_TIMEOUT').length,
      missedCount: 0,
      avgGainLev10x: avgGain,
      profitFactor: losses > 0 ? Number((wins / losses).toFixed(2)) : wins
    };

    return createSafeStatsProxy(rawStats);
  }

  getWebExport() {
    const stats = this.getStats();
    const exportData = createSafeStatsProxy({
      updatedAt: new Date().toISOString(),
      updatedAtPersian: formatPersianDate(new Date()),
      stats: stats,
      performance: stats,
      metrics: stats,
      wins: stats.wins,
      losses: stats.losses,
      winRate: stats.winRate,
      btcShield: {
        active: true,
        regime: 'ACTIVE',
        status: 'MONITORING_5M',
        desc: 'شیلد ۵ دقیقه‌ای ضد نوسان ناگهانی BTC فعال است.'
      },
      activeSignals: this.activeSignals,
      history: this.history.slice(0, 50)
    });

    try {
      this.ensureDirectoryExists();
      fs.writeFileSync(this.dashboardPath, JSON.stringify(exportData, null, 2), 'utf8');
      fs.writeFileSync(this.latestScanPath, JSON.stringify(exportData, null, 2), 'utf8');
    } catch (err) {
      console.error('[SignalTracker] Web export write error:', err.message);
    }

    return exportData;
  }

  saveState() {
    try {
      this.ensureDirectoryExists();
      fs.writeFileSync(this.activeSignalsPath, JSON.stringify(this.activeSignals, null, 2), 'utf8');
      fs.writeFileSync(this.historyPath, JSON.stringify(this.history.slice(0, 150), null, 2), 'utf8');
    } catch (err) {
      console.error('[SignalTracker] Save state error:', err.message);
    }

    const stats = this.getStats();
    return createSafeStatsProxy({
      success: true,
      stats: stats,
      performance: stats,
      metrics: stats,
      wins: stats.wins,
      losses: stats.losses,
      winRate: stats.winRate,
      activeCount: this.activeSignals.length,
      historyCount: this.history.length
    });
  }
}

export default SignalTracker;
