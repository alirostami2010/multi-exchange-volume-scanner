/**
 * src/tracking/signalTracker.js
 * 
 * هسته مدیریت و رهگیری هوشمند پوزیشن‌ها با هوش نقدینگی نهنگ
 * مجهز به سیستم ضد اسپم گزارش روزانه، ریسک‌فری خودکار، تریلینگ رانر،
 * پرواز بدون ورود (Missed Run)، گزارش‌های ۱۵ دقیقه‌ای و کارنامه روزانه
 */

import fs from 'node:fs';
import path from 'node:path';
import { fetchCandles } from '../services/gate.js';

const ACTIVE_SIGNALS_FILE = path.resolve('data/active-signals.json');
const DAILY_PERF_FILE = path.resolve('data/daily-performance.json');
const LAST_REPORT_FILE = path.resolve('data/last-daily-report.json');

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * خواندن عمومی و ایمن هر فایل JSON (آبجکت یا آرایه)
 */
function loadJson(filePath, fallback = {}) {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(data);
      if (parsed !== null && parsed !== undefined) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn(`Safe-read notice for ${filePath}: ${err.message}`);
  }
  return fallback;
}

/**
 * خواندن تضمینی آرایه‌ها با استخراج خودکار از ساختارهای تو در تو
 */
function loadArraySafely(filePath, fallback = []) {
  try {
    const parsed = loadJson(filePath, null);
    if (Array.isArray(parsed)) return parsed;

    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.activeSignals)) return parsed.activeSignals;
      if (Array.isArray(parsed.signals)) return parsed.signals;
      if (Array.isArray(parsed.dailyPerformance)) return parsed.dailyPerformance;
      if (Array.isArray(parsed.days)) return parsed.days;
      if (Array.isArray(parsed.trades)) return parsed.trades;
    }
  } catch (err) {
    console.warn(`Array-read notice for ${filePath}: ${err.message}`);
  }
  return fallback;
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
    this.activeSignals = loadArraySafely(ACTIVE_SIGNALS_FILE, []);
    this.dailyPerformance = loadArraySafely(DAILY_PERF_FILE, []);
    this.statusQueue = [];
  }

  /**
   * ثبت سیگنال‌های جدید همگام با نهنگ
   */
  registerSignals(newSignals, btcRegime) {
    if (!Array.isArray(newSignals) || newSignals.length === 0) return [];
    if (!Array.isArray(this.activeSignals)) this.activeSignals = [];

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
        status: 'PENDING_ENTRY',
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
   * آپدیت زنده پوزیشن‌ها (سربه‌سر، تریلینگ، پرواز، خروج)
   */
  async updateLiveSignals(btcRegime) {
    if (!Array.isArray(this.activeSignals)) {
      this.activeSignals = [];
    }

    const liveUpdates = [];
    const remainingActive = [];
    const closedThisRun = [];

    for (const sig of this.activeSignals) {
      if (!sig || !sig.symbol) continue;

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

        // محاسبه سود لحظه‌ای
        sig.pnlPercent = Number((((isLong ? currentPrice - sig.entryPrice : sig.entryPrice - currentPrice) / sig.entryPrice) * 100).toFixed(2));

        // بیشینه سود مسیر (R)
        const peakPrice = isLong ? highestSince : lowestSince;
        const maxR = Number((Math.abs(peakPrice - sig.entryPrice) / (initialRisk || 1)).toFixed(2));
        if (maxR > (sig.maxProfitR || 0)) {
          sig.maxProfitR = maxR;
        }

        // بررسی پرواز بدون لمس ورود (Missed Run)
        if (sig.status === 'PENDING_ENTRY') {
          const entryTriggered = isLong ? lowestSince <= sig.entryPrice : highestSince >= sig.entryPrice;
          const targetHitFirst = isLong ? highestSince >= sig.tp1 : lowestSince <= sig.tp1;

          if (targetHitFirst && !entryTriggered) {
            sig.status = 'MISSED_RUN';
            sig.missedEntry = true;
            sig.tp1Hit = true;
            liveUpdates.push({
              type: 'MISSED_RUN',
              symbol: sig.symbol,
              direction: sig.direction,
              price: sig.tp1,
              message: 'پرواز موفق به سمت تارگت اول بدون فعال‌سازی اردر ورود'
            });
            remainingActive.push(sig);
            continue;
          } else if (entryTriggered) {
            sig.status = 'OPEN';
          } else {
            if (Date.now() - sig.createdAt > 24 * 60 * 60 * 1000) {
              closedThisRun.push({ ...sig, exitReason: 'EXPIRED_NO_ENTRY', exitPrice: currentPrice, realizedR: 0 });
              continue;
            }
            remainingActive.push(sig);
            continue;
          }
        }

        // لمس تارگت ۱ و ریسک‌فری شدن
        if (!sig.tp1Hit) {
          const hitTp1 = isLong ? highestSince >= sig.tp1 : lowestSince <= sig.tp1;
          if (hitTp1) {
            sig.tp1Hit = true;
            sig.currentStopLoss = sig.entryPrice;
            liveUpdates.push({
              type: 'TP1_HIT',
              symbol: sig.symbol,
              direction: sig.direction,
              price: sig.tp1,
              pnlPercent: sig.pnlPercent
            });
          }
        }

        // لمس تارگت ۲ و قفل سود تریلینگ رانر
        if (sig.tp1Hit && !sig.tp2Hit) {
          const hitTp2 = isLong ? highestSince >= sig.tp2 : lowestSince <= sig.tp2;
          if (hitTp2) {
            sig.tp2Hit = true;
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

        // لمس تارگت ۳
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

        // خروج در استاپ لاس یا استاپ سود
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
            realizedR = 0.5;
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
            message: `معامله با خروج ${exitReason} خاتمه یافت.`
          });

          continue;
        }

        // آماده‌سازی صف پیام وضعیت ۱۵ دقیقه‌ای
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

    if (closedThisRun.length > 0) {
      this.recordClosedTrades(closedThisRun);
    }

    saveJson(ACTIVE_SIGNALS_FILE, this.activeSignals);
    return liveUpdates;
  }

  /**
   * ثبت در کارنامه روزانه
   */
  recordClosedTrades(closedTrades) {
    if (!Array.isArray(this.dailyPerformance)) this.dailyPerformance = [];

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
        reportedToTelegram: false,
        trades: []
      };
      this.dailyPerformance.unshift(dayEntry);
    }

    if (!Array.isArray(dayEntry.trades)) dayEntry.trades = [];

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

    this.dailyPerformance = this.dailyPerformance.slice(0, 20);
    saveJson(DAILY_PERF_FILE, this.dailyPerformance);
  }

  consumeStatusMessages() {
    const messages = [...this.statusQueue];
    this.statusQueue = [];
    return messages;
  }

  /**
   * صدور گزارش شبانه‌روزی با قفل سختگیرانه ضد اسپم (دقیقاً یک‌بار در شبانه‌روز)
   */
  maybeGenerateDailyReport() {
    if (!Array.isArray(this.dailyPerformance)) return null;

    const now = Date.now();
    const today = getTehranDateString(now);
    const dayData = this.dailyPerformance.find(d => d.date === today);

    if (!dayData || !Array.isArray(dayData.trades) || dayData.trades.length === 0) return null;

    // ۱. بررسی قفل داخل حافظه روزانه
    if (dayData.reportedToTelegram) {
      return null;
    }

    // ۲. بررسی قفل فایل مجزا
    const lastReportInfo = loadJson(LAST_REPORT_FILE, {});
    if (lastReportInfo && lastReportInfo.date === today) {
      dayData.reportedToTelegram = true;
      return null;
    }

    // ۳. فعال‌سازی قفل‌ها برای جلوگیری قطعی از تکرار
    dayData.reportedToTelegram = true;
    saveJson(DAILY_PERF_FILE, this.dailyPerformance);
    saveJson(LAST_REPORT_FILE, { date: today, sentAt: now });

    return {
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
  }

  getWebExport() {
    let allWins = 0;
    let allLosses = 0;
    let allNeutral = 0;
    let totalR = 0;

    const closedHistory = [];
    const perfList = Array.isArray(this.dailyPerformance) ? this.dailyPerformance : [];

    for (const d of perfList) {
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
      activeSignals: Array.isArray(this.activeSignals) ? this.activeSignals : [],
      closedSignals: closedHistory.slice(0, 40),
      dailyPerformance: perfList,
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
