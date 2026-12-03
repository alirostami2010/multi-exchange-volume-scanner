import fs from 'node:fs';
import path from 'node:path';
import { fetchCandles } from '../services/gate.js';

const TRACKER_FILE = path.resolve('data/active-signals.json');
const PERFORMANCE_FILE = path.resolve('data/performance-summary.json');

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

export class SignalTracker {
  constructor() {
    this.activeSignals = [];
    this.history = [];
    this.loadState();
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
        JSON.stringify({ activeSignals: this.activeSignals, history: this.history.slice(-300) }, null, 2),
        'utf8'
      );
    } catch (e) {
      // نادیده گرفتن خطا
    }
  }

  registerSignals(newSignals) {
    const added = [];
    for (const sig of newSignals) {
      // جلوگیری از ثبت تکراری ارزی که پوزیشن باز دارد
      const exists = this.activeSignals.some(s => s.symbol === sig.symbol && s.status === 'OPEN');
      if (!exists && sig.vipScore >= 4) {
        const tracked = {
          ...sig,
          id: `${sig.symbol}_${Date.now()}`,
          originalStopLoss: sig.stopLoss,
          currentStopLoss: sig.stopLoss,
          status: 'OPEN',
          tp1Hit: false,
          tp2Hit: false,
          runnerMode: false,
          highestPrice: sig.entryPrice,
          lowestPrice: sig.entryPrice,
          openedAt: Date.now(),
          lastUpdated: Date.now()
        };
        this.activeSignals.push(tracked);
        added.push(tracked);
      }
    }
    if (added.length) this.saveState();
    return added;
  }

  async updateLiveSignals() {
    const updates = [];

    for (const signal of this.activeSignals) {
      if (signal.status !== 'OPEN') continue;

      try {
        const candles = await fetchCandles(signal.symbol, '5m', 12);
        if (!candles || !candles.length) continue;

        const currentCandle = candles[candles.length - 1];
        const high = Math.max(...candles.map(c => c.high));
        const low = Math.min(...candles.map(c => c.low));

        signal.highestPrice = Math.max(signal.highestPrice, high);
        signal.lowestPrice = Math.min(signal.lowestPrice, low);
        signal.lastUpdated = Date.now();

        // -------------------------------------------------------------
        // پایش پوزیشن لانگ (LONG)
        // -------------------------------------------------------------
        if (signal.direction === 'LONG') {
          // لمس استاپ لاس
          if (low <= signal.currentStopLoss) {
            signal.status = 'CLOSED';
            signal.exitPrice = signal.currentStopLoss;
            signal.exitReason = signal.tp1Hit ? 'RISK_FREE_BE_EXIT' : 'STOP_LOSS';
            signal.realizedR = signal.tp1Hit ? 0.6 : -1.0;
            signal.closedAt = Date.now();
            updates.push({ signal, event: signal.exitReason });
            continue;
          }

          // رسیدن به تارگت ۱ -> ریسک صفر (Breakeven)
          if (!signal.tp1Hit && high >= signal.tp1) {
            signal.tp1Hit = true;
            signal.currentStopLoss = Number((signal.entryPrice * 1.001).toFixed(6));
            updates.push({ signal, event: 'TP1_HIT_RISK_FREE' });
          }

          // رسیدن به تارگت ۲ -> فعال‌سازی رانر و قفل سود روی تارگت ۱
          if (signal.tp1Hit && !signal.tp2Hit && high >= signal.tp2) {
            signal.tp2Hit = true;
            signal.runnerMode = true;
            signal.currentStopLoss = signal.tp1;
            updates.push({ signal, event: 'TP2_HIT_RUNNER_ACTIVATED' });
          }

          // دنبال‌کننده روند (Runner Trailing)
          if (signal.runnerMode) {
            const recentSwingLow = Math.min(...candles.slice(-4, -1).map(c => c.low));
            if (recentSwingLow > signal.currentStopLoss) {
              signal.currentStopLoss = Number(recentSwingLow.toFixed(6));
              updates.push({ signal, event: 'TRAILING_STOP_ADVANCED' });
            }
          }
        }

        // -------------------------------------------------------------
        // پایش پوزیشن شورت (SHORT)
        // -------------------------------------------------------------
        if (signal.direction === 'SHORT') {
          // لمس استاپ لاس
          if (high >= signal.currentStopLoss) {
            signal.status = 'CLOSED';
            signal.exitPrice = signal.currentStopLoss;
            signal.exitReason = signal.tp1Hit ? 'RISK_FREE_BE_EXIT' : 'STOP_LOSS';
            signal.realizedR = signal.tp1Hit ? 0.6 : -1.0;
            signal.closedAt = Date.now();
            updates.push({ signal, event: signal.exitReason });
            continue;
          }

          // رسیدن به تارگت ۱ -> ریسک صفر
          if (!signal.tp1Hit && low <= signal.tp1) {
            signal.tp1Hit = true;
            signal.currentStopLoss = Number((signal.entryPrice * 0.999).toFixed(6));
            updates.push({ signal, event: 'TP1_HIT_RISK_FREE' });
          }

          // رسیدن به تارگت ۲ -> فعال‌سازی رانر
          if (signal.tp1Hit && !signal.tp2Hit && low <= signal.tp2) {
            signal.tp2Hit = true;
            signal.runnerMode = true;
            signal.currentStopLoss = signal.tp1;
            updates.push({ signal, event: 'TP2_HIT_RUNNER_ACTIVATED' });
          }

          // دنبال‌کننده روند شورت
          if (signal.runnerMode) {
            const recentSwingHigh = Math.max(...candles.slice(-4, -1).map(c => c.high));
            if (recentSwingHigh < signal.currentStopLoss) {
              signal.currentStopLoss = Number(recentSwingHigh.toFixed(6));
              updates.push({ signal, event: 'TRAILING_STOP_ADVANCED' });
            }
          }
        }

        // منقضی شدن معامله‌های راکد بعد از ۱۶ ساعت
        if (!signal.tp1Hit && Date.now() - signal.openedAt > 16 * 3600 * 1000) {
          signal.status = 'EXPIRED_STAGNANT';
          signal.closedAt = Date.now();
          updates.push({ signal, event: 'EXPIRED_STAGNANT' });
        }
      } catch (err) {
        // خطا در پایش یک نماد
      }
    }

    const closed = this.activeSignals.filter(s => s.status !== 'OPEN');
    if (closed.length) {
      this.history.push(...closed);
      this.activeSignals = this.activeSignals.filter(s => s.status === 'OPEN');
      this.updatePerformanceSummary();
    }

    if (updates.length || closed.length) {
      this.saveState();
    }

    return updates;
  }

  updatePerformanceSummary() {
    try {
      const total = this.history.length;
      if (!total) return;

      const wins = this.history.filter(h => (h.realizedR || 0) > 0).length;
      const losses = this.history.filter(h => (h.realizedR || 0) < 0).length;
      const be = this.history.filter(h => (h.realizedR || 0) === 0).length;
      const winRate = total > 0 ? (wins / (wins + losses || 1)) * 100 : 0;

      const summary = {
        totalSignals: total,
        wins,
        losses,
        breakEvens: be,
        winRate: Number(winRate.toFixed(1)),
        activeCount: this.activeSignals.length,
        updatedAt: Date.now()
      };

      ensureDir(PERFORMANCE_FILE);
      fs.writeFileSync(PERFORMANCE_FILE, JSON.stringify(summary, null, 2), 'utf8');
    } catch (e) {
      // نادیده گرفتن خطا
    }
  }

  getActiveSignals() {
    return this.activeSignals;
  }

  getRecentHistory() {
    return this.history.slice(-50);
  }
}
