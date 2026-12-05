/**
 * src/scanner/marketScanner.js
 * 
 * 🎯 موتور اسکنر اسکالپ ساختارمحور (Human-Like Structural Scalp Sniper)
 * 
 * 🧠 فلسفه طراحی:
 * ۱. حذف تمام قوانین عددی خشک و فیلترهای صلب درصدی.
 * ۲. رفتار کاملاً ارگانیک و شناور متناسب با DNA و دامنه نوسان اختصاصی هر ارز (Dynamic ATR & Volatility).
 * ۳. تحلیل لایه‌به‌لایه‌ای همانند یک تریدر اسکالپر انسانی:
 *    - ساختار کلان (۱۵ دقیقه): شناسایی شکار نقدینگی (Liquidity Sweep) و آهنربای نقدینگی مقابل (Opposing Magnet).
 *    - ساختار خرد و ماشه (۵ دقیقه): شناسایی بیس فشردگی (Base/Coil) و شلیک کندلی (Breakout Ignition).
 *    - حد ضرر ساختاری (Structural Invalidation): دقیقاً در تراز ابطال بیس ۵ دقیقه‌ای؛ نه یک سنت بالاتر نه یک سنت پایین‌تر.
 *    - تارگت فرانت‌ران (Front-Running TP): خروج ۱۰۰٪ نقد در ۷۰٪ تا ۷۵٪ مسیر به سوی نقدینگی ماژور جهت مصونیت از کلک‌های سقف/کف.
 */

import { fetchCandles, fetchTickers } from '../services/gate.js';

const BTC_SYMBOL = 'BTC_USDT';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function getPersianTimeStr() {
  try {
    return new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date());
  } catch {
    return new Date().toLocaleTimeString('fa-IR');
  }
}

/**
 * محاسبه دامنه نوسان واقعی شناور (Dynamic ATR) متناسب با نبض هر ارز
 */
function calculateDynamicAtr(candles, period = 14) {
  if (!candles || candles.length < 5) return 0;
  const p = Math.min(period, candles.length - 1);
  let sum = 0;
  for (let i = candles.length - p; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const prevC = candles[i - 1].close;
    sum += Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
  }
  return sum / p;
}

/**
 * کشف سویینگ‌های ساختاری ماژور به روش طبیعی چشم تریدر
 */
function extractMarketStructureSwings(candles) {
  const highs = [];
  const lows = [];

  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    const prev1 = candles[i - 1];
    const prev2 = candles[i - 2];
    const next1 = candles[i + 1];
    const next2 = candles[i + 2];

    // قله ماژور (سقف موضعی با واکنش معنادار)
    if (c.high > prev1.high && c.high > prev2.high && c.high > next1.high && c.high > next2.high) {
      highs.push({ price: c.high, time: c.time, index: i });
    }

    // دره ماژور (کف موضعی با جمع‌آوری نقدینگی)
    if (c.low < prev1.low && c.low < prev2.low && c.low < next1.low && c.low < next2.low) {
      lows.push({ price: c.low, time: c.time, index: i });
    }
  }

  return { highs, lows };
}

/**
 * ۱. ارزیابی رژیم و محافظ ۵ دقیقه‌ای بیت‌کوین (BTC Dynamic Shield)
 */
export async function getBtcRegime() {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '15m', 50),
      fetchCandles(BTC_SYMBOL, '5m', 30)
    ]);

    if (!c15m || !c15m.length || !c5m || !c5m.length) {
      throw new Error('BTC candle stream interrupted');
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const atr5m = calculateDynamicAtr(c5m, 10);

    // محاسبه تغییرات اخیر و نبض شتابی کندل جاری
    const candleBody = Math.abs(last5m.close - last5m.open);
    const isExtremeExpansion = candleBody > (atr5m * 2.2);

    // دامپ یا پامپ ناگهانی و غیرعادی که امنیت پوزیشن‌های آلت‌کوین‌ها را مختل می‌کند
    const isViolent5mDrop = (last5m.close < last5m.open) && isExtremeExpansion;
    const isViolent5mPump = (last5m.close > last5m.open) && isExtremeExpansion;

    const pFirst = c15m[0].close;
    const changePct = Number((((currentPrice - pFirst) / pFirst) * 100).toFixed(2));

    return {
      symbol: BTC_SYMBOL,
      price: currentPrice,
      trend: changePct > 1.0 ? 'BULLISH' : (changePct < -1.0 ? 'BEARISH' : 'RANGE'),
      change6h: changePct,
      safeForLong: !isViolent5mDrop,
      safeForShort: !isViolent5mPump,
      isViolent5mDrop,
      isViolent5mPump
    };
  } catch (err) {
    console.warn('[BTC Shield] Operating in permissive mode:', err.message);
    return {
      symbol: BTC_SYMBOL,
      price: 0,
      trend: 'RANGE',
      change6h: 0,
      safeForLong: true,
      safeForShort: true,
      isViolent5mDrop: false,
      isViolent5mPump: false
    };
  }
}

/**
 * ۲. واکاوی عمیق ساختاری یک نماد بدون هیچ قانون عددی سفت و سخت
 */
async function evaluateScalpSymbol(symbol, btcRegime) {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(symbol, '15m', 50),
      fetchCandles(symbol, '5m', 40)
    ]);

    if (!c15m || c15m.length < 25 || !c5m || c5m.length < 20) {
      return null;
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const prev5m = c5m[c5m.length - 2];
    const atr5m = calculateDynamicAtr(c5m, 14);

    if (atr5m <= 0 || currentPrice <= 0) return null;

    // استخراج سطوح کلان ساختار ۱۵ دقیقه
    const structure15m = extractMarketStructureSwings(c15m);
    const structure5m = extractMarketStructureSwings(c5m);

    // تعریف بیس فشردگی در تایم‌فریم ۵ دقیقه (لانچ‌پد پرتاب)
    const baseCandles5m = c5m.slice(-6, -1);
    const baseHigh = Math.max(...baseCandles5m.map(c => Math.max(c.open, c.close)));
    const baseLow = Math.min(...baseCandles5m.map(c => Math.min(c.open, c.close)));
    const baseAbsoluteLow = Math.min(...baseCandles5m.map(c => c.low));
    const baseAbsoluteHigh = Math.max(...baseCandles5m.map(c => c.high));

    let signal = null;

    // =========================================================================
    // سناریوی خرید (LONG): شکار نقدینگی کف + خروج انفجاری از بیس ۵ دقیقه
    // =========================================================================
    if (btcRegime.safeForLong) {
      // بررسی پرتاب رو به بالای کندل ۵ دقیقه (Ignition Spark)
      const sparkUp = (last5m.close > baseHigh && last5m.close > last5m.open) ||
                      (prev5m.close > baseHigh && last5m.close >= baseHigh);

      if (sparkUp) {
        // یافتن استخر نقدینگی ماژور بالای سر (نزدیک‌ترین مقاومت واقعی بدون فاصله دستوری)
        const upper15mLevels = structure15m.highs.map(h => h.price).filter(p => p > currentPrice + (atr5m * 0.5));
        const upper5mLevels = structure5m.highs.map(h => h.price).filter(p => p > currentPrice + (atr5m * 0.5));
        
        let targetResistance = null;
        if (upper15mLevels.length > 0) {
          targetResistance = Math.min(...upper15mLevels);
        } else if (upper5mLevels.length > 0) {
          targetResistance = Math.min(...upper5mLevels);
        } else {
          // در صورت نبود سقف تاریخی در دیدرس، بر مبنای گسترش موجی ساختار حرکت می‌کند
          targetResistance = currentPrice + (atr5m * 3.5);
        }

        // استاپ ساختاری: شکست کف بیس پرتاب ۵ دقیقه + حاشیه نویز ذاتی ارز
        const structuralStop = Number((baseAbsoluteLow - (atr5m * 0.15)).toFixed(6));

        // تک‌تارگت فرانت‌ران: خروج ۱۰۰٪ قبل از مقاومت (روی ۷۵٪ مسیر نقدینگی)
        const totalDistance = targetResistance - currentPrice;
        const singleTp = Number((currentPrice + (totalDistance * 0.75)).toFixed(6));

        const risk = currentPrice - structuralStop;
        const reward = singleTp - currentPrice;

        // فقط وقتی معامله منطقی است که ریوارد بزرگتر از ریسک ساختاری باشد
        if (risk > 0 && reward > risk * 1.1) {
          const targetGainPct = Number(((reward / currentPrice) * 100).toFixed(2));
          const stopDistancePct = Number(((risk / currentPrice) * 100).toFixed(2));
          const rr = Number((reward / risk).toFixed(1));

          const entryMin = Number((currentPrice - (atr5m * 0.1)).toFixed(6));
          const entryMax = Number((currentPrice + (atr5m * 0.1)).toFixed(6));

          signal = {
            symbol,
            direction: 'LONG',
            entryPrice: currentPrice,
            entryMin,
            entryMax,
            entryZone: [entryMin, entryMax],
            structuralStop,
            stopLoss: structuralStop,
            singleTp,
            target: singleTp,
            tp1: singleTp,
            tp2: null,
            tp3: null,
            isSingleTp: true,
            targetGainPct,
            stopDistancePct,
            slDistancePct: stopDistancePct,
            rrRatio: rr,
            riskRewardRatio: rr,
            expectedProfitLev10x: Number((targetGainPct * 10).toFixed(1)),
            expectedProfitLev20x: Number((targetGainPct * 20).toFixed(1)),
            confidence: 90,
            setupType: 'SCALP_IGNITION_LONG',
            holdingTimeExpected: '۱۵ تا ۶۰ دقیقه',
            whaleTrap: `خروج پرقدرت از بیس فشرده ۵ دقیقه با هدف نقدینگی سقف ساختار در ${targetResistance}`,
            timeline: [
              {
                timestamp: new Date().toISOString(),
                timePersian: getPersianTimeStr(),
                titlePersian: '⚡️ شلیک ساختاری و صدور سیگنال خرید (LONG)',
                desc: `ورود در محدوده ${currentPrice} با استاپ ساختاری زیر بیس در ${structuralStop} و تارگت فرانت‌ران در ${singleTp}.`
              }
            ]
          };
        }
      }
    }

    // =========================================================================
    // سناریوی فروش (SHORT): هانت سقف + سقوط از بیس ۵ دقیقه
    // =========================================================================
    if (!signal && btcRegime.safeForShort) {
      // بررسی پرتاب رو به پایین کندل ۵ دقیقه (Breakdown Spark)
      const sparkDown = (last5m.close < baseLow && last5m.close < last5m.open) ||
                        (prev5m.close < baseLow && last5m.close <= baseLow);

      if (sparkDown) {
        // یافتن استخر نقدینگی ماژور کف (نزدیک‌ترین حمایت واقعی)
        const lower15mLevels = structure15m.lows.map(l => l.price).filter(p => p < currentPrice - (atr5m * 0.5));
        const lower5mLevels = structure5m.lows.map(l => l.price).filter(p => p < currentPrice - (atr5m * 0.5));

        let targetSupport = null;
        if (lower15mLevels.length > 0) {
          targetSupport = Math.max(...lower15mLevels);
        } else if (lower5mLevels.length > 0) {
          targetSupport = Math.max(...lower5mLevels);
        } else {
          targetSupport = currentPrice - (atr5m * 3.5);
        }

        // استاپ ساختاری: سقف بیس پرتاب ۵ دقیقه + حاشیه نویز ذاتی ارز
        const structuralStop = Number((baseAbsoluteHigh + (atr5m * 0.15)).toFixed(6));

        // تک‌تارگت فرانت‌ران: خروج ۱۰۰٪ قبل از حمایت (روی ۷۵٪ مسیر نقدینگی)
        const totalDistance = currentPrice - targetSupport;
        const singleTp = Number((currentPrice - (totalDistance * 0.75)).toFixed(6));

        const risk = structuralStop - currentPrice;
        const reward = currentPrice - singleTp;

        if (risk > 0 && reward > risk * 1.1) {
          const targetGainPct = Number(((reward / currentPrice) * 100).toFixed(2));
          const stopDistancePct = Number(((risk / currentPrice) * 100).toFixed(2));
          const rr = Number((reward / risk).toFixed(1));

          const entryMin = Number((currentPrice - (atr5m * 0.1)).toFixed(6));
          const entryMax = Number((currentPrice + (atr5m * 0.1)).toFixed(6));

          signal = {
            symbol,
            direction: 'SHORT',
            entryPrice: currentPrice,
            entryMin,
            entryMax,
            entryZone: [entryMin, entryMax],
            structuralStop,
            stopLoss: structuralStop,
            singleTp,
            target: singleTp,
            tp1: singleTp,
            tp2: null,
            tp3: null,
            isSingleTp: true,
            targetGainPct,
            stopDistancePct,
            slDistancePct: stopDistancePct,
            rrRatio: rr,
            riskRewardRatio: rr,
            expectedProfitLev10x: Number((targetGainPct * 10).toFixed(1)),
            expectedProfitLev20x: Number((targetGainPct * 20).toFixed(1)),
            confidence: 90,
            setupType: 'SCALP_IGNITION_SHORT',
            holdingTimeExpected: '۱۵ تا ۶۰ دقیقه',
            whaleTrap: `ریزش پرشتاب از بیس فشرده ۵ دقیقه با هدف نقدینگی کف ساختار در ${targetSupport}`,
            timeline: [
              {
                timestamp: new Date().toISOString(),
                timePersian: getPersianTimeStr(),
                titlePersian: '⚡️ شلیک ساختاری و صدور سیگنال فروش (SHORT)',
                desc: `ورود در محدوده ${currentPrice} با استاپ ساختاری بالای بیس در ${structuralStop} و تارگت فرانت‌ران در ${singleTp}.`
              }
            ]
          };
        }
      }
    }

    return signal;
  } catch (err) {
    return null;
  }
}

/**
 * ۳. اسکن فراگیر بازار و کشف موقعیت‌های زنده بر پایه ساختار طبیعی
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Fetching active futures tickers from Gate.io...');

  let tickers = [];
  try {
    tickers = await fetchTickers();
  } catch (e) {
    console.error('Failed to fetch tickers:', e.message);
    tickers = [];
  }

  // انتخاب ارزهای فعال و دارای جریان نقدی بدون محدودیت دلاری سخت‌گیرانه
  const candidates = (Array.isArray(tickers) ? tickers : [])
    .map(t => {
      const sym = t.contract || t.name || t.symbol || '';
      const vol = Number(
        t.volume_24h_settle ||
        t.volume_24h_quote ||
        t.volume_24h_usd ||
        t.volume24hUsd ||
        (Number(t.volume_24h || 0) * Number(t.last || 0)) ||
        0
      );
      return { ...t, symbol: sym, volumeUsd: vol };
    })
    .filter(t => t.symbol && t.symbol.endsWith('_USDT') && t.symbol !== BTC_SYMBOL && t.volumeUsd > 100000)
    .sort((a, b) => b.volumeUsd - a.volumeUsd)
    .slice(0, 50);

  console.log(`Evaluating structure on ${candidates.length} active assets...`);

  const signals = [];
  const batchSize = 5;

  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(item => evaluateScalpSymbol(item.symbol, btcRegime))
    );

    for (const res of batchResults) {
      if (res) {
        signals.push(res);
        console.log(`>>> [Scalp Sniper Hit] ${res.symbol} (${res.direction}) R:R=${res.rrRatio} TP=${res.singleTp} SL=${res.structuralStop}`);
      }
    }

    await sleep(50);
  }

  // مرتب‌سازی بر اساس نسبت سود به ریسک ساختاری (R:R)
  signals.sort((a, b) => b.rrRatio - a.rrRatio);

  console.log(`>>> Scan finished in ${Date.now() - startTime}ms. Setups identified: ${signals.length}`);

  return {
    timestamp: new Date().toISOString(),
    executionDurationMs: Date.now() - startTime,
    btcRegime: {
      price: btcRegime.price,
      trend: btcRegime.trend,
      change6h: btcRegime.change6h,
      safeForLong: btcRegime.safeForLong,
      safeForShort: btcRegime.safeForShort
    },
    universeCount: tickers.length,
    scannedCount: candidates.length,
    signalsCount: signals.length,
    signals,
    topOpportunities: signals.slice(0, 3)
  };
}
