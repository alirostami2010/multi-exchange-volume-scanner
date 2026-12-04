/**
 * src/tracking/signalTracker.js
 * 
 * هسته مدیریت و رهگیری هوشمند پوزیشن‌ها با هوش نقدینگی نهنگ
 * پشتیبانی از ریسک‌فری خودکار، تریلینگ رانر، پرواز بدون ورود (Missed Run)،
 * گزارش‌های دوره‌ای ۱۵ دقیقه‌ای و آرشیو پایدار کارنامه روزانه
 */

import fs from 'node:fs';
import path from 'node:path';
import { fetchCandles } from '../services/gate.js';

const ACTIVE_SIGNALS_FILE = path.resolve('data/active-signals.json');
const DAILY_PERF_FILE = path.resolve('data/daily-performance.json');

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadJson(filePath, defaultValue) {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data);
    }
  } catch (err) {
    console.warn(`Failed to read ${filePath}, using default:`, err.message);
  }
  return defaultValue;
}

function saveJson(filePath, data) {
  try {
    ensureDir(filePath);
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error(`Failed to write ${filePath}:`, err.message);
  }
}

/**
 * دریافت تاریخ امروز به وقت تهران (UTC + 3:30)
 */
function getTehranDateString(timestamp = Date.now()) {
  const d = new Date(timestamp + (3.5 * 60 * 60 * 1000));
  return d.toISOString().split('T')[0];
}

export class SignalTracker {
  constructor() {
    this.activeSignals = loadJson(ACTIVE_SIGNALS_FILE, []);
    this.dailyPerformance = loadJson(DAILY_PERF_FILE, []);
    this.statusQueue = [];
  }

  /**
   * ثبت سیگنال‌های جدید بدون از دست دادن اطلاعات ارزشمند نهنگ
   */
  registerSignals(newSignals, btcRegime) {
    if (!Array.isArray(newSignals) || newSignals.length === 0) return [];

    const registered = [];
    const existingSymbols = new Set(this.activeSignals.map(s => s.symbol));

    for (const raw of newSignals) {
      if (!raw || !raw.symbol || existingSymbols.has(raw.symbol)) continue;

      const risk = Math.abs(raw.entryPrice - raw.stopLoss);
      if (risk <= 0) continue;

      const signal = {
        id: `${raw.symbol}_${Date.now()}`,
        symbol: raw.symbol,
        direction: raw.direction,
        status: 'PENDING_ENTRY', // ابتدا در انتظار تایید ورود
        entryPrice: Number(raw.entryPrice),
        currentStopLoss: Number(raw.stopLoss),
        initialStopLoss: Number(raw.stopLoss),
        tp1: Number(raw.tp1),
        tp2: Number(raw.tp2),
        tp3: Number(raw.tp3),
        riskRewardRatio: raw.riskRewardRatio || 2.0,
        confidence: raw.confidence || 85,
        setupType: raw.setupType || 'WHALE_SWEEP',
        whaleTrap: raw.whaleTrap || 'ستاپ نقدینگی نهنگ',
        evidence: raw.evidence || [],
        synchrony: raw.synchrony || {},
        lastPrice: Number(raw.entryPrice),
        pnlPercent: 0,
        maxProfitR: 0,
        tp1Hit: false,
        tp2Hit: false,
        tp3Hit: false,
        missedEntry: false,
        createdAt: Date.now(),
        lastStatusSentAt: 0,
        btcAtSignal: {
          price: btcRegime?.price || 0,
          trend: btcRegime?.trend || 'RANGE',
          change6h: btcRegime?.change6h || 0,
          fuelDirection: btcRegime?.commander?.fuelDirection || 'NEUTRAL'
        }
      };

      this.activeSignals.push(signal);
      registered.push(signal);
      existingSymbols.add(signal.symbol);
    }

    if (registered.length > 0) {
      saveJson(ACTIVE_SIGNALS_FILE, this.activeSignals);
    }

    return registered;
  }

  /**
   * آپدیت زنده پوزیشن‌ها، اعمال سربه‌سر، فعال‌سازی رانر، بررسی پرواز و خروج‌ها
   */
  async updateLiveSignals(btcRegime) {
    const liveUpdates = [];
    const remainingActive = [];
    const closedThisRun = [];

    for (const sig of this.activeSignals) {
      try {
        const candles = await fetchCandles(sig.symbol, '15m', 15);
        if (!candles || candles.length === 0) {
          remainingActive.push(sig);
          continue;
        }

        const latestCandle = candles[candles.length - 1];
        const currentPrice = latestCandle.close;
        const highestSince = Math.max(...candles.map(c => c.high));
        const lowestSince = Math.min(...candles.map(c => c.low));

        sig.lastPrice = currentPrice;

        const isLong = sig.direction === 'LONG';
        const initialRisk = Math.abs(sig.entryPrice - sig.initialStopLoss);

        // محاسبه سود/زیان لحظه‌ای بر مبنای نقطه ورود
        sig.pnlPercent = Number((((isLong ? currentPrice - sig.entryPrice : sig.entryPrice - currentPrice) / sig.entryPrice) * 100).toFixed(2));

        // محاسبه بیشینه سود مسیر بر حسب R
        const peakPrice = isLong ? highestSince : lowestSince;
        const maxR = Number((Math.abs(peakPrice - sig.entryPrice) / (initialRisk || 1)).toFixed(2));
        if (maxR > sig.maxProfitR) {
          sig.maxProfitR = maxR;
        }

        // =====================================================================
        // فاز ۱: پوزیشن در انتظار ورود (PENDING_ENTRY)
        // =====================================================================
        if (sig.status === 'PENDING_ENTRY') {
          const entryTriggered = isLong ? lowestSince <= sig.entryPrice : highestSince >= sig.entryPrice;
          const targetHitFirst = isLong ? highestSince >= sig.tp1 : lowestSince <= sig.tp1;

          if (targetHitFirst && !entryTriggered) {
            // پرواز بدون ورود (Missed Run): تایید جهت‌یابی موفق
            sig.status = 'MISSED_RUN';
            sig.missedEntry = true;
            sig.tp1Hit = true;
            liveUpdates.push({
              type: 'MISSED_RUN',
              symbol: sig.symbol,
              direction: sig.direction,
              price: sig.tp1,
              message: 'قیمت بدون لمس ورود به تارگت اول رسید (پرواز تایید شد)'
            });
            remainingActive.push(sig);
            continue;
          } else if (entryTriggered) {
            sig.status = 'OPEN';
          } else {
            // انقضا در صورت عدم فعال‌سازی اردر بیش از ۲۴ ساعت
            if (Date.now() - sig.createdAt > 24 * 60 * 60 * 1000) {
              closedThisRun.push({ ...sig, exitReason: 'EXPIRED_NO_ENTRY', exitPrice: currentPrice, realizedR: 0 });
              continue;
            }
            remainingActive.push(sig);
            continue;
          }
        }

        // =====================================================================
        // فاز ۲: پوزیشن فعال (OPEN یا MISSED_RUN در حال تعقیب تارگت‌های بالاتر)
        // =====================================================================

        // ۱. بررسی تارگت اول و ریسک‌صفر (Breakeven)
        if (!sig.tp1Hit) {
          const hitTp1 = isLong ? highestSince >= sig.tp1 : lowestSince <= sig.tp1;
          if (hitTp1) {
            sig.tp1Hit = true;
            sig.currentStopLoss = sig.entryPrice; // ریسک‌صفر مطلق
            liveUpdates.push({
              type: 'TP1_HIT',
              symbol: sig.symbol,
              direction: sig.direction,
              price: sig.tp1,
              pnlPercent: sig.pnlPercent
            });
          }
        }

        // ۲. بررسی تارگت دوم و فعال‌سازی تریلینگ رانر
        if (sig.tp1Hit && !sig.tp2Hit) {
          const hitTp2 = isLong ? highestSince >= sig.tp2 : lowestSince <= sig.tp2;
          if (hitTp2) {
            sig.tp2Hit = true;
            // انتقال استاپ به بالای تارگت ۱ جهت قفل سود مطمئن
            sig.currentStopLoss = Number((isLong ? sig.tp1 * 1.002 : sig.tp1 * 0.998).toFixed(6));
            liveUpdates.push({
              type: 'TP2_HIT',
              symbol: sig.symbol,
              direction: sig.direction,
              price: sig.tp2,
              pnlPercent: sig.pnlPercent
            });
          }
        }

        // ۳. بررسی تارگت سوم
        if (sig.tp2Hit && !sig.tp3Hit) {
          const hitTp3 = isLong ? highestSince >= sig.tp3 : lowestSince <= sig.tp3;
          if (hitTp3) {
            sig.tp3Hit = true;
            sig.currentStopLoss = Number((isLong ? sig.tp2 * 1.002 : sig.tp2 * 0.998).toFixed(6));
            liveUpdates.push({
              type: 'TP3_HIT',
              symbol: sig.symbol,
              direction: sig.direction,
              price: sig.tp3,
              realizedR: Number((sig.maxProfitR).toFixed(2))
            });
          }
        }

        // ۴. بررسی خروج با حد ضرر یا استاپ سود تریلینگ
        const stopTriggered = isLong ? lowestSince <= sig.currentStopLoss : highestSince >= sig.currentStopLoss;

        if (stopTriggered) {
          let exitReason = 'STOP_LOSS';
          let realizedR = -1.0;

          if (sig.tp3Hit) {
            exitReason = 'RUNNER_EXITED_AFTER_ALL_TARGETS';
            realizedR = sig.maxProfitR > 0 ? sig.maxProfitR : 3.5;
          } else if (sig.tp2Hit) {
            exitReason = 'RUNNER_TRAIL_EXIT';
            realizedR = 2.0;
          } else if (sig.tp1Hit) {
            exitReason = 'RISK_FREE_BE_EXIT';
            realizedR = 0.5; // سود بخش اول نقدشده
          } else if (sig.missedEntry) {
            exitReason = 'MISSED_ENTRY_FULL_TARGET';
            realizedR = sig.maxProfitR;
          }

          closedThisRun.push({
            ...sig,
            status: 'CLOSED',
            exitReason,
            exitPrice: sig.currentStopLoss,
            realizedR: Number(realizedR.toFixed(2)),
            closedAt: Date.now()
          });

          liveUpdates.push({
            type: exitReason === 'STOP_LOSS' ? 'STOP_LOSS_HIT' : (exitReason === 'RISK_FREE_BE_EXIT' ? 'RISK_FREE_BE_EXIT' : 'RUNNER_TRAIL_UPDATE'),
            symbol: sig.symbol,
            direction: sig.direction,
            price: sig.currentStopLoss,
            realizedR,
            message: `معامله با دلیل ${exitReason} بسته شد.`
          });

          continue; // خارج شد، به لیست فعال برنمی‌گردد
        }

        // بررسی پیام وضعیت ۱۵ دقیقه‌ای
        const now = Date.now();
        if (now - (sig.lastStatusSentAt || 0) >= 15 * 60 * 1000) {
          sig.lastStatusSentAt = now;
          const nextTarget = !sig.tp1Hit ? sig.tp1 : (!sig.tp2Hit ? sig.tp2 : sig.tp3);
          const dist = Number((Math.abs(nextTarget - currentPrice) / currentPrice * 100).toFixed(2));

          this.statusQueue.push({
            symbol: sig.symbol,
            direction: sig.direction,
            lastPrice: currentPrice,
            pnlPercent: sig.pnlPercent,
            nextTarget,
            distancePercent: dist,
            currentStopLoss: sig.currentStopLoss,
            maxProfitR: sig.maxProfitR,
            phaseLabel: !sig.tp1Hit ? 'در مسیر استخر ۱' : (!sig.tp2Hit ? 'ریسک‌فری (در مسیر استخر ۲)' : 'رانر سود فعال')
          });
        }

        remainingActive.push(sig);
      } catch (err) {
        remainingActive.push(sig);
      }
    }

    this.activeSignals = remainingActive;

    // آرشیو معاملات بسته‌شده
    if (closedThisRun.length > 0) {
      this.recordClosedTrades(closedThisRun);
    }

    saveJson(ACTIVE_SIGNALS_FILE, this.activeSignals);
    return liveUpdates;
  }

  /**
   * ثبت معاملات خاتمه‌یافته در کارنامه روزانه
   */
  recordClosedTrades(closedTrades) {
    const today = getTehranDateString();
    let dayEntry = this.dailyPerformance.find(d => d.date === today);

    if (!dayEntry) {
      dayEntry = {
        date: today,
        wins: 0,
        losses: 0,
        neutral: 0,
        missedRuns: 0,
        totalR: 0,
        winRate: 0,
        trades: []
      };
      this.dailyPerformance.unshift(dayEntry);
    }

    for (const t of closedTrades) {
      dayEntry.trades.push(t);
      if (t.realizedR > 0) dayEntry.wins++;
      else if (t.realizedR < 0) dayEntry.losses++;
      else dayEntry.neutral++;

      if (t.missedEntry) dayEntry.missedRuns++;
      dayEntry.totalR = Number((dayEntry.totalR + (t.realizedR || 0)).toFixed(2));
    }

    const totalDecisive = dayEntry.wins + dayEntry.losses;
    dayEntry.winRate = totalDecisive > 0 ? Math.round((dayEntry.wins / totalDecisive) * 100) : 0;

    // حداکثر نگهداری ۲۰ روز اخیر
    this.dailyPerformance = this.dailyPerformance.slice(0, 20);
    saveJson(DAILY_PERF_FILE, this.dailyPerformance);
  }

  /**
   * تخلیه صف پیام‌های دوره‌ای تلگرام
   */
  consumeStatusMessages() {
    const messages = [...this.statusQueue];
    this.statusQueue = [];
    return messages;
  }

  /**
   * بررسی و صدور گزارش شبانه‌روزی در صورت سررسید ۲۴ ساعته
   */
  maybeGenerateDailyReport() {
    const today = getTehranDateString();
    const dayData = this.dailyPerformance.find(d => d.date === today);

    if (!dayData || dayData.trades.length === 0) return null;

    const lastReportDate = loadJson(path.resolve('data/last-daily-report.json'), {}).date;
    if (lastReportDate === today) return null;

    const report = {
      date: today,
      dateFa: new Date().toLocaleDateString('fa-IR'),
      totals: {
        winRate: dayData.winRate,
        totalR: dayData.totalR,
        wins: dayData.wins,
        losses: dayData.losses,
        neutral: dayData.neutral
      },
      missedRuns: dayData.missedRuns || 0,
      tradesCount: dayData.trades.length
    };

    saveJson(path.resolve('data/last-daily-report.json'), { date: today, generatedAt: Date.now() });
    return report;
  }

  /**
   * خروجی جامع و پایدار برای وب‌سایت و داشبورد
   */
  getWebExport() {
    let allWins = 0;
    let allLosses = 0;
    let allNeutral = 0;
    let totalR = 0;

    const closedHistory = [];
    for (const d of this.dailyPerformance) {
      allWins += d.wins || 0;
      allLosses += d.losses || 0;
      allNeutral += d.neutral || 0;
      totalR += d.totalR || 0;
      if (Array.isArray(d.trades)) {
        closedHistory.push(...d.trades);
      }
    }

    const totalDecisive = allWins + allLosses;
    const overallWinRate = totalDecisive > 0 ? Math.round((allWins / totalDecisive) * 100) : 0;

    return {
      activeSignals: this.activeSignals,
      closedSignals: closedHistory.slice(0, 40),
      dailyPerformance: this.dailyPerformance,
      totals: {
        winRate: overallWinRate,
        totalR: Number(totalR.toFixed(2)),
        wins: allWins,
        losses: allLosses,
        neutral: allNeutral
      }
    };
  }
      }
