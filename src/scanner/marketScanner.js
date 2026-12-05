/**
 * src/scanner/marketScanner.js
 * 
 * 🎯 موتور اسکنر اسکالپ نهادی (Institutional Liquidity Hunter)
 * 
 * 👁 نحوه دید انسان معامله‌گر:
 * ۱. تایم‌فریم ۱۵ دقیقه: رصد سویینگ‌های کلیدی برای شکار نقدینگی (False Breakout / Liquidity Sweep).
 * ۲. تایم‌فریم ۵ دقیقه: تاییدیه تغییر ساختار (MSS) و کندل بازگشتی پرقدرت (Displacement).
 * ۳. حد ضرر ساختاری (Structural Stop): دقیقاً پشت شدوی هانت نقدینگی با حاشیه نویز ذاتی نوسان (نه استاپ چسبیده به قیمت).
 * ۴. تارگت فرانت‌ران (Front-Running TP): خروج ۱۰۰٪ نقدینگی در ۷۵٪ مسیر به سوی نقدینگی مقابل جهت فرار از دیوار سفارشات مخالف.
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
 * محاسبه نوسان واقعی ذاتی هر ارز (ATR)
 */
function calculateAtr(candles, period = 14) {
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
 * استخراج پیوت‌های ماژور ساختار چارت
 */
function extractSwings(candles, left = 2, right = 2) {
  const highs = [];
  const lows = [];

  for (let i = left; i < candles.length - right; i++) {
    const cur = candles[i];
    let isHigh = true;
    let isLow = true;

    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (candles[j].high >= cur.high) isHigh = false;
      if (candles[j].low <= cur.low) isLow = false;
    }

    if (isHigh) highs.push({ price: cur.high, index: i, time: cur.time });
    if (isLow) lows.push({ price: cur.low, index: i, time: cur.time });
  }

  return { highs, lows };
}

/**
 * ۱. ارزیابی رژیم و محافظ ۵ دقیقه‌ای بیت‌کوین
 */
export async function getBtcRegime() {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '15m', 40),
      fetchCandles(BTC_SYMBOL, '5m', 30)
    ]);

    if (!c15m || !c15m.length || !c5m || !c5m.length) {
      throw new Error('BTC candle stream unavailable');
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const atr5m = calculateAtr(c5m, 12);

    const candleBody = Math.abs(last5m.close - last5m.open);
    const isExtremeExpansion = candleBody > (atr5m * 2.4);

    const isViolent5mDrop = (last5m.close < last5m.open) && isExtremeExpansion;
    const isViolent5mPump = (last5m.close > last5m.open) && isExtremeExpansion;

    const pStart = c15m[0].close;
    const change6h = Number((((currentPrice - pStart) / pStart) * 100).toFixed(2));

    let trend = 'RANGE';
    if (change6h > 1.2 && !isViolent5mDrop) trend = 'BULLISH';
    else if (change6h < -1.2 && !isViolent5mPump) trend = 'BEARISH';

    return {
      symbol: BTC_SYMBOL,
      price: currentPrice,
      trend,
      change6h,
      safeForLong: !isViolent5mDrop,
      safeForShort: !isViolent5mPump,
      isViolent5mDrop,
      isViolent5mPump
    };
  } catch (err) {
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
 * ۲. ارزیابی ساختاری یک جفت‌ارز با تحلیل پرایس‌اکشن انسانی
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

    const currentPrice = Number(c5m[c5m.length - 1].close);
    const last5m = c5m[c5m.length - 1];
    const prev5m = c5m[c5m.length - 2];
    const atr5m = calculateAtr(c5m, 12);

    if (!currentPrice || atr5m <= 0) return null;

    const swings15m = extractSwings(c15m.slice(0, -1), 2, 2);
    const swings5m = extractSwings(c5m.slice(0, -1), 2, 2);

    let signal = null;

    // =========================================================================
    // ستاپ خرید (LONG): شکار نقدینگی کف (Sweep) + تاییدیه بازگشت در ۵ دقیقه
    // =========================================================================
    if (btcRegime.safeForLong && swings15m.lows.length > 0) {
      // پیدا کردن کف ماژور اخیر
      const keyLow15m = swings15m.lows[swings15m.lows.length - 1].price;
      
      // بررسی نفوذ شدو به زیر کف در ۱۰ کندل اخیر و بازپس‌گیری سطح
      const recent10Candles = c15m.slice(-10);
      const lowestWickInSweep = Math.min(...recent10Candles.map(c => c.low));
      const hasSweptFloor = lowestWickInSweep <= keyLow15m;
      const isReclaimed = currentPrice > keyLow15m;

      // تاییدیه ۵ دقیقه: خروج پرقدرت از فشردگی ۵ دقیقه اخیر
      const baseCandles5m = c5m.slice(-6, -1);
      const baseHigh5m = Math.max(...baseCandles5m.map(c => Math.max(c.open, c.close)));
      const is5mMss = (last5m.close >= baseHigh5m && last5m.close > last5m.open) ||
                      (prev5m.close >= baseHigh5m && currentPrice >= baseHigh5m * 0.999);

      if (hasSweptFloor && isReclaimed && is5mMss) {
        // استخر نقدینگی مقابل (نزدیک‌ترین سقف واقعی ۱۵ یا ۵ دقیقه)
        const upperLevels = swings15m.highs.map(h => h.price)
          .concat(swings5m.highs.map(h => h.price))
          .filter(p => p > currentPrice + (atr5m * 0.7));

        const opposingResistance = upperLevels.length > 0 ? Math.min(...upperLevels) : currentPrice + (atr5m * 3.2);

        // استاپ ساختاری: پشت شدوی کف هانت نقدینگی با حاشیه امن ATR
        let structuralStop = Number((lowestWickInSweep - (atr5m * 0.2)).toFixed(6));
        
        // اطمینان از قرار داشتن استاپ در فاصله منطقی (حداقل ۰.۴٪ فاصله جهت دوری از نویز اسپرد)
        if (structuralStop >= currentPrice * 0.996) {
          structuralStop = Number((currentPrice * 0.993).toFixed(6));
        }

        // تارگت فرانت‌ران: خروج ۱۰۰٪ نقد روی ۷۵٪ مسیر مقاومت
        const totalDistance = opposingResistance - currentPrice;
        const singleTp = Number((currentPrice + (totalDistance * 0.75)).toFixed(6));

        const risk = currentPrice - structuralStop;
        const reward = singleTp - currentPrice;

        // نسبت سود به ریسک منطقی (بزرگتر از ۱.۲۵)
        if (risk > 0 && reward > 0 && (reward / risk) >= 1.25) {
          const targetGainPct = Number(((reward / currentPrice) * 100).toFixed(2));
          const stopDistancePct = Number(((risk / currentPrice) * 100).toFixed(2));
          const rr = Number((reward / risk).toFixed(1));

          const nowIso = new Date().toISOString();
          const nowPersian = getPersianTimeStr();

          signal = {
            symbol,
            direction: 'LONG',
            entryPrice: currentPrice,
            entryMin: Number((currentPrice * 0.999).toFixed(6)),
            entryMax: Number((currentPrice * 1.001).toFixed(6)),
            entryZone: [Number((currentPrice * 0.999).toFixed(6)), Number((currentPrice * 1.001).toFixed(6))],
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
            confidence: 93,
            setupType: 'SWEEP_RECLAIM_LONG',
            holdingTimeExpected: '۳۰ تا ۹۰ دقیقه',
            createdAt: nowIso,
            timePersian: nowPersian,
            whaleTrap: `استاپ‌های کف ${keyLow15m} جمع‌آوری شد؛ خروج پرقدرت ۵ دقیقه‌ای با هدف فرانت‌ران مقاومت ${opposingResistance}`,
            timeline: [
              {
                timestamp: nowIso,
                timePersian: nowPersian,
                titlePersian: '⚡️ شکار نقدینگی و صدور سیگنال خرید (LONG)',
                desc: `ورود در ${currentPrice} | استاپ ساختاری: ${structuralStop} | تارگت فرانت‌ران: ${singleTp}`
              }
            ]
          };
        }
      }
    }

    // =========================================================================
    // ستاپ فروش (SHORT): شکار نقدینگی سقف (Sweep) + ریزش ساختاری ۵ دقیقه
    // =========================================================================
    if (!signal && btcRegime.safeForShort && swings15m.highs.length > 0) {
      const keyHigh15m = swings15m.highs[swings15m.highs.length - 1].price;

      const recent10Candles = c15m.slice(-10);
      const highestWickInSweep = Math.max(...recent10Candles.map(c => c.high));
      const hasSweptCeiling = highestWickInSweep >= keyHigh15m;
      const isReclaimedDown = currentPrice < keyHigh15m;

      const baseCandles5m = c5m.slice(-6, -1);
      const baseLow5m = Math.min(...baseCandles5m.map(c => Math.min(c.open, c.close)));
      const is5mBreakdown = (last5m.close <= baseLow5m && last5m.close < last5m.open) ||
                            (prev5m.close <= baseLow5m && currentPrice <= baseLow5m * 1.001);

      if (hasSweptCeiling && isReclaimedDown && is5mBreakdown) {
        const lowerLevels = swings15m.lows.map(l => l.price)
          .concat(swings5m.lows.map(l => l.price))
          .filter(p => p < currentPrice - (atr5m * 0.7));

        const opposingSupport = lowerLevels.length > 0 ? Math.max(...lowerLevels) : currentPrice - (atr5m * 3.2);

        let structuralStop = Number((highestWickInSweep + (atr5m * 0.2)).toFixed(6));
        if (structuralStop <= currentPrice * 1.004) {
          structuralStop = Number((currentPrice * 1.007).toFixed(6));
        }

        const totalDistance = currentPrice - opposingSupport;
        const singleTp = Number((currentPrice - (totalDistance * 0.75)).toFixed(6));

        const risk = structuralStop - currentPrice;
        const reward = currentPrice - singleTp;

        if (risk > 0 && reward > 0 && (reward / risk) >= 1.25) {
          const targetGainPct = Number(((reward / currentPrice) * 100).toFixed(2));
          const stopDistancePct = Number(((risk / currentPrice) * 100).toFixed(2));
          const rr = Number((reward / risk).toFixed(1));

          const nowIso = new Date().toISOString();
          const nowPersian = getPersianTimeStr();

          signal = {
            symbol,
            direction: 'SHORT',
            entryPrice: currentPrice,
            entryMin: Number((currentPrice * 0.999).toFixed(6)),
            entryMax: Number((currentPrice * 1.001).toFixed(6)),
            entryZone: [Number((currentPrice * 0.999).toFixed(6)), Number((currentPrice * 1.001).toFixed(6))],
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
            confidence: 93,
            setupType: 'SWEEP_RECLAIM_SHORT',
            holdingTimeExpected: '۳۰ تا ۹۰ دقیقه',
            createdAt: nowIso,
            timePersian: nowPersian,
            whaleTrap: `خریداران هیجانی در سقف ${keyHigh15m} به دام افتادند؛ ریزش ۵ دقیقه‌ای با هدف فرانت‌ران حمایت ${opposingSupport}`,
            timeline: [
              {
                timestamp: nowIso,
                timePersian: nowPersian,
                titlePersian: '⚡️ شکار نقدینگی و صدور سیگنال فروش (SHORT)',
                desc: `ورود در ${currentPrice} | استاپ ساختاری: ${structuralStop} | تارگت فرانت‌ران: ${singleTp}`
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
 * ۳. اسکن بازار فیوچرز Gate.io
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Scanning liquid Gate.io futures for true institutional sweeps...');

  let tickers = [];
  try {
    tickers = await fetchTickers();
  } catch (e) {
    console.error('Failed to fetch tickers:', e.message);
    tickers = [];
  }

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
    .filter(t => t.symbol && t.symbol.endsWith('_USDT') && t.symbol !== BTC_SYMBOL && t.volumeUsd > 1000000)
    .sort((a, b) => b.volumeUsd - a.volumeUsd)
    .slice(0, 45);

  console.log(`Evaluating structure on ${candidates.length} candidate pairs...`);

  const signals = [];
  const batchSize = 5;

  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(item => evaluateScalpSymbol(item.symbol, btcRegime))
    );

    for (const res of results) {
      if (res) {
        signals.push(res);
        console.log(`>>> [High-Conviction Sweep] ${res.symbol} (${res.direction}) R:R=${res.rrRatio} | Entry: ${res.entryPrice} | TP: ${res.singleTp} | SL: ${res.structuralStop}`);
      }
    }

    await sleep(40);
  }

  // انتخاب حداکثر ۲ ستاپ گلچین‌شده با بالاترین کیفیت
  signals.sort((a, b) => b.rrRatio - a.rrRatio);
  const bestSignals = signals.slice(0, 2);

  console.log(`>>> Scan finished in ${Date.now() - startTime}ms. High-Conviction setups: ${bestSignals.length}`);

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
    signalsCount: bestSignals.length,
    signals: bestSignals,
    topOpportunities: bestSignals
  };
}
