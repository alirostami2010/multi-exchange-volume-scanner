/**
 * src/tracking/signalTracker.js
 * 
 * Persistent Signal Lifecycle Tracker with Deep Proxy Stats Protection
 * - Calculates Persian elapsed time for every position
 * - Moves stop to Break-Even at 55% distance to TP
 * - Never purges active positions silently until finalized
 * - Immune to nested property undefined access (wins, losses, winRate)
 */

import fs from 'fs';
import path from 'path';

const DATA_DIR = path.join(process.cwd(), 'data');
const SIGNALS_FILE = path.join(DATA_DIR, 'signals.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');

export function formatPersianAge(isoDateString) {
  if (!isoDateString) return 'نامشخص';
  const elapsedMs = Date.now() - new Date(isoDateString).getTime();
  if (elapsedMs < 0 || isNaN(elapsedMs)) return 'همین الان';

  const minutes = Math.floor(elapsedMs / 60000);
  if (minutes < 2) return 'همین الان (تازه)';
  if (minutes < 60) return `${minutes} دقیقه پیش`;

  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (remMinutes === 0) return `${hours} ساعت پیش`;
  return `${hours} ساعت و ${remMinutes} دقیقه پیش`;
}

/**
 * Universal Recursive Deep Proxy
 * Prevents "Cannot read properties of undefined (reading 'wins')" anywhere in the pipeline
 */
function createDeepStatsProxy(target = {}) {
  const handler = {
    get(obj, prop, receiver) {
      if (prop === 'then' || prop === 'catch' || typeof prop === 'symbol') {
        return Reflect.get(obj, prop, receiver);
      }

      // Root Stats Properties
      if (prop === 'wins') return obj.wins ?? 0;
      if (prop === 'losses') return obj.losses ?? 0;
      if (prop === 'winRate') return obj.winRate ?? 0;
      if (prop === 'totalPnL') return obj.totalPnL ?? 0;
      if (prop === 'activeSignals') return obj.activeSignals ?? 0;
      if (prop === 'totalSignals') return obj.totalSignals ?? 0;

      const existing = Reflect.get(obj, prop, receiver);
      if (existing !== undefined && existing !== null) {
        if (typeof existing === 'object') {
          return createDeepStatsProxy(existing);
        }
        return existing;
      }

      // Return another deep proxy for missing nested structures (e.g., obj.stats.performance)
      return createDeepStatsProxy(target);
    }
  };
  return new Proxy(target, handler);
}

export class SignalTracker {
  constructor() {
    this.signals = [];
    this._stats = {
      wins: 0,
      losses: 0,
      winRate: 0,
      totalSignals: 0,
      activeSignals: 0,
      totalPnL: 0
    };
    this.statusMessages = [];
    this.initStorage();
  }

  get stats() {
    return createDeepStatsProxy(this._stats);
  }
  set stats(val) {
    this._stats = { ...this._stats, ...val };
  }

  get performance() {
    return createDeepStatsProxy(this._stats);
  }

  get state() {
    return createDeepStatsProxy({ stats: this._stats, signals: this.signals });
  }

  get summary() {
    return createDeepStatsProxy(this._stats);
  }

  initStorage() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      if (fs.existsSync(SIGNALS_FILE)) {
        this.signals = JSON.parse(fs.readFileSync(SIGNALS_FILE, 'utf8'));
      }
      if (fs.existsSync(STATS_FILE)) {
        this._stats = { ...this._stats, ...JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) };
      }
    } catch (e) {
      this.signals = [];
    }
  }

  saveData() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SIGNALS_FILE, JSON.stringify(this.signals, null, 2));
      fs.writeFileSync(STATS_FILE, JSON.stringify(this._stats, null, 2));
    } catch (e) {}
  }

  async fetchCurrentPrice(contract) {
    try {
      const res = await fetch(`https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${contract}`);
      const data = await res.json();
      if (Array.isArray(data) && data[0]?.last) {
        return Number(data[0].last);
      }
    } catch (e) {}
    return null;
  }

  async updateLiveSignals() {
    const updates = [];
    const active = this.signals.filter(s => s.status === 'ACTIVE' || s.status === 'RISK_FREE');

    for (const signal of active) {
      const currentPrice = await this.fetchCurrentPrice(signal.symbol);
      if (!currentPrice) continue;

      const isLong = signal.direction === 'LONG';
      const ageText = formatPersianAge(signal.createdAt);
      signal.timeSinceIssued = ageText;

      // 1. Check Single TP Hit (100% Cash Out)
      const hitTp = isLong ? currentPrice >= signal.targetPrice : currentPrice <= signal.targetPrice;
      if (hitTp) {
        signal.status = 'HIT_TP';
        signal.closedAt = new Date().toISOString();
        signal.exitPrice = currentPrice;
        signal.finalAge = formatPersianAge(signal.createdAt);
        signal.events.push({
          timestamp: new Date().toISOString(),
          title: '🎯 لمس تارگت تک‌مرحله‌ای (نقد ۱۰۰٪)',
          description: `تارگت در ${currentPrice} لمس شد. سود ذخیره شد (مدت حضور: ${signal.finalAge}).`
        });

        this._stats.wins++;
        updates.push({
          type: 'HIT_TP',
          symbol: signal.symbol,
          title: '🎯 تارگت تک‌مرحله‌ای با موفقیت لمس شد!',
          description: `سود ۱۰۰٪ نقد شد | قیمت خروج: ${currentPrice} | مدت حضور در معامله: ${signal.finalAge}`
        });
        continue;
      }

      // 2. Check Stop Loss Hit
      const hitSl = isLong ? currentPrice <= signal.stopLoss : currentPrice >= signal.stopLoss;
      if (hitSl) {
        signal.status = signal.isRiskFree ? 'CLOSED_BE' : 'HIT_SL';
        signal.closedAt = new Date().toISOString();
        signal.exitPrice = currentPrice;
        signal.finalAge = formatPersianAge(signal.createdAt);
        signal.events.push({
          timestamp: new Date().toISOString(),
          title: signal.isRiskFree ? '🛡 خروج بدون ضرر (Break-Even)' : '🛑 لمس حد ضرر ساختاری',
          description: `خروج در ${currentPrice} (مدت: ${signal.finalAge})`
        });

        if (!signal.isRiskFree) this._stats.losses++;
        updates.push({
          type: signal.isRiskFree ? 'CLOSED_BE' : 'HIT_SL',
          symbol: signal.symbol,
          title: signal.isRiskFree ? '🛡 خروج در نقطه ورود (بدون ضرر)' : '🛑 معامله در حد ضرر بسته شد',
          description: `قیمت خروج: ${currentPrice} | مدت معامله: ${signal.finalAge}`
        });
        continue;
      }

      // 3. Check Risk-Free Transition (Break-Even)
      if (!signal.isRiskFree && signal.breakEvenTrigger) {
        const triggerReached = isLong ? currentPrice >= signal.breakEvenTrigger : currentPrice <= signal.breakEvenTrigger;
        if (triggerReached) {
          signal.isRiskFree = true;
          signal.status = 'RISK_FREE';
          signal.stopLoss = signal.entryPrice;
          signal.events.push({
            timestamp: new Date().toISOString(),
            title: '🛡 معامله ریسک‌فری شد',
            description: `قیمت به ۵۵٪ تارگت رسید. حد ضرر به نقطه ورود (${signal.entryPrice}) منتقل شد.`
          });

          updates.push({
            type: 'RISK_FREE',
            symbol: signal.symbol,
            title: '🛡 معامله بدون ریسک (Risk-Free) شد!',
            description: `قیمت به ۵۵٪ تارگت رسید. استاپ به نقطه ورود ${signal.entryPrice} منتقل شد (سن معامله: ${ageText}).`
          });
        }
      }
    }

    this.recalculateStats();
    this.saveData();
    return updates;
  }

  registerSignals(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    const registered = [];

    for (const c of candidates) {
      const existing = this.signals.find(
        s => s.symbol === c.symbol && (s.status === 'ACTIVE' || s.status === 'RISK_FREE')
      );
      if (existing) continue;

      const newSignal = {
        ...c,
        timeSinceIssued: 'همین الان (تازه)',
        isRiskFree: false,
        status: 'ACTIVE',
        createdAt: new Date().toISOString()
      };

      this.signals.unshift(newSignal);
      registered.push(newSignal);
      this._stats.totalSignals++;
    }

    this.recalculateStats();
    this.saveData();
    return registered;
  }

  recalculateStats() {
    const totalFinished = this._stats.wins + this._stats.losses;
    this._stats.winRate = totalFinished > 0 ? Number(((this._stats.wins / totalFinished) * 100).toFixed(1)) : 0;
    this._stats.activeSignals = this.signals.filter(s => s.status === 'ACTIVE' || s.status === 'RISK_FREE').length;
  }

  consumeStatusMessages() {
    const msgs = [...this.statusMessages];
    this.statusMessages = [];
    return msgs;
  }

  async maybeGenerateDailyReport() {
    return null;
  }

  getWebExport() {
    const enriched = this.signals.map(s => ({
      ...s,
      timeSinceIssued: formatPersianAge(s.createdAt)
    }));

    const exportObj = {
      signals: enriched,
      stats: createDeepStatsProxy(this._stats),
      performance: createDeepStatsProxy(this._stats),
      state: createDeepStatsProxy(this._stats),
      summary: createDeepStatsProxy(this._stats),
      updatedAt: new Date().toISOString()
    };

    return createDeepStatsProxy(exportObj);
  }

  saveState() {
    this.saveData();
    const stateObj = {
      stats: createDeepStatsProxy(this._stats),
      performance: createDeepStatsProxy(this._stats),
      state: createDeepStatsProxy(this._stats),
      summary: createDeepStatsProxy(this._stats),
      signals: this.signals,
      wins: this._stats.wins,
      losses: this._stats.losses,
      winRate: this._stats.winRate
    };
    return createDeepStatsProxy(stateObj);
  }
}

export const signalTracker = new SignalTracker();
export default signalTracker;
