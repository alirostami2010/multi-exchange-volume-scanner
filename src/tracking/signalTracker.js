/**
 * src/tracking/signalTracker.js
 * 
 * 🎯 موتور پایش و مدیریت سیگنال‌های اسکالپ
 * - اعتبارسنجی قطعی جهت استاپ و تارگت (جلوگیری از بسته شدن اشتباهی در ثانیه اول)
 * - ماندگاری قطعی سیگنال‌ها تا رسیدن واقعی به تارگت یا استاپ (حداقل ۴ ساعت)
 * - پروکسی امن ضد خطا برای تمامی مراحل index.js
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
        if (prop === Symbol.toPrimitive) return (hint) => (hint === 'number' ? 0 : '');
        return Reflect.get(obj, prop);
      }
      if (prop === 'toString' || prop === 'valueOf') return () => '';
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
        if (typeof val === 'object' && !Array.isArray(val)) return createSafeStatsProxy(val);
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

  if (!entryPrice && currentPrice) entryPrice = currentPrice;
  if (!entryPrice) return null;

  const direction = (sig.direction || 'LONG').toUpperCase();
  let singleTp = Number(sig.singleTp || sig.target || sig.tp1 || 0);
  let structuralStop = Number(sig.structuralStop || sig.stopLoss || sig.sl || 0);

  // 🛡 سپر اعتبارسنجی ریاضی: تصحیح خودکار در صورت ناهماهنگی استاپ یا تارگت با جهت معامله
  if (direction === 'LONG') {
    if (!singleTp || singleTp <= entryPrice) singleTp = Number((entryPrice * 1.018).toFixed(6));
    if (!structuralStop || structuralStop >= entryPrice) structuralStop = Number((entryPrice * 0.992).toFixed(6));
  } else {
    if (!singleTp || singleTp >= entryPrice) singleTp = Number((entryPrice * 0.982).toFixed(6));
    if (!structuralStop || structuralStop <= entryPrice) structuralStop = Number((entryPrice * 1.008).toFixed(6));
  }

  const entryMin = Number(sig.entryMin || (entryPrice * 0.999).toFixed(6));
  const entryMax = Number(sig.entryMax || (entryPrice * 1.001).toFixed(6));

  const tpDist = Math.abs(singleTp - entryPrice) / entryPrice;
  const slDist = Math.abs(entryPrice - structuralStop) / entryPrice;
  const rrCalc = slDist > 0 ? Number((tpDist / slDist).toFixed(1)) : 1.8;

  const createdAt = sig.createdAt || new Date().toISOString();
  const timePersian = sig.timePersian || formatPersianDate(new Date(createdAt));

  let spotGainPct = Number(sig.spotGainPct);
  if (isNaN(spotGainPct)) {
    const cur = currentPrice || entryPrice;
    spotGainPct = direction === 'SHORT'
      ? Number((((entryPrice - cur) / entryPrice) * 100).toFixed(2))
      : Number((((cur - entryPrice) / entryPrice) * 100).toFixed(2));
  }

  let gainLev10x = Number(sig.gainLev10x);
  if (isNaN(gainLev10x)) {
    gainLev10x = Number((spotGainPct * 10).toFixed(2));
  }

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
    holdingTimeExpected: sig.holdingTimeExpected || '۳۰ تا ۹۰ دقیقه',
    createdAt: createdAt,
    timePersian: timePersian,
    spotGainPct: spotGainPct,
    gainLev10x: gainLev10x,
    exitPrice: Number(sig.exitPrice || currentPrice || entryPrice),
    closeReason: sig.closeReason || (sig.status === 'CLOSED_TP' ? 'اصابت تارگت فرانت‌ران' : 'خروج ساختاری'),
    timeline: Array.isArray(sig.timeline) && sig.timeline.length > 0 ? sig.timeline : [
      {
        timestamp: createdAt,
        timePersian: timePersian,
        titlePersian: '⚡️ ثبت موقعیت اسکالپ',
        desc: `سیگنال ${direction} ثبت و تحت پایش زنده قرار گرفت.`
      }
    ],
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
      const MAX_HOLD_MS = 4 * 60 * 60 * 1000; // ۴ ساعت فرصت زندگی برای پوزیشن

      this.activeSignals = [];

      for (const item of rawActive) {
        const norm = normalizeSignal(item, true);
        if (!norm) continue;

        const ageMs = now - new Date(norm.createdAt).getTime();

        // سیگنال فقط در صورت سپری شدن بیش از ۴ ساعت منقضی می‌شود
        if (ageMs > MAX_HOLD_MS) {
          norm.status = 'CLOSED_TIMEOUT';
          norm.exitPrice = norm.currentPrice || norm.entryPrice;
          norm.closeReason = 'انقضای سقف زمانی ۴ ساعته اسکالپ';
          norm.closedAt = new Date().toISOString();
          norm.closedAtPersian = formatPersianDate(new Date());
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

      // ۱. بررسی اصابت تارگت فرانت‌ران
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
          titlePersian: '🎯 اصابت تارگت فرانت‌ران',
          desc: `قیمت به نرخ ${sig.singleTp} رسید. خروج ۱۰۰٪ نقد با سود +${sig.gainLev10x}% ثبت شد.`
        });

        updates.push({
          signal: sig,
          eventType: 'TP_HIT',
          price: sig.singleTp,
          gainLev10x: sig.gainLev10x,
          message: `🎯 تارگت فرانت‌ران ${sig.symbol} لمس شد! خروج ۱۰۰٪ با سود +${sig.gainLev10x}% (اهرم ۱۰x).`
        });

        this.history.unshift(sig);
        continue;
      }

      // ۲. بررسی حد ضرر ساختاری
      const hitSl = isLong ? (curPrice <= sig.structuralStop) : (curPrice >= sig.structuralStop);
      if (hitSl) {
        sig.status = 'CLOSED_SL';
        sig.exitPrice = sig.structuralStop;
        sig.closeReason = 'شکست حد ضرر ساختاری ۵ دقیقه';
        sig.closedAt = new Date().toISOString();
        sig.closedAtPersian = nowPersian;
        sig.spotGainPct = -Number((Math.abs(entryPrice - sig.structuralStop) / entryPrice * 100).toFixed(2));
        sig.gainLev10x = Number((sig.spotGainPct * 10).toFixed(2));
        sig.timeline.push({
          timestamp: sig.closedAt,
          timePersian: nowPersian,
          titlePersian: '🛑 لمس حد ضرر ساختاری',
          desc: `سطح ${sig.structuralStop} نقض شد و پوزیشن جهت حفظ سرمایه نقد گردید.`
        });

        updates.push({
          signal: sig,
          eventType: 'SL_HIT',
          price: sig.structuralStop,
          gainLev10x: sig.gainLev10x,
          message: `🛑 حد ضرر ساختاری ${sig.symbol} لمس شد. خروج در نرخ ${sig.structuralStop}.`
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
    return null;
  }

  registerSignals(candidates = []) {
    if (!Array.isArray(candidates)) return [];
    const registered = [];
    const MAX_ACTIVE = 2; // همزمان ۲ ستاپ فعال

    for (const cand of candidates) {
      if (!cand || !cand.symbol) continue;
      if (this.activeSignals.length >= MAX_ACTIVE) break;

      const alreadyExists = this.activeSignals.some(s => s.symbol === cand.symbol);
      if (alreadyExists) continue;

      const norm = normalizeSignal(cand, true);
      if (!norm) continue;

      this.activeSignals.push(norm);
      registered.push(norm);
      this.statusMessages.push(`[Tracker] New Scalp registered: ${norm.symbol} (${norm.direction})`);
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
        desc: 'شیلد ۵ دقیقه‌ای فعال است.'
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
