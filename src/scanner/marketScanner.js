/**
 * src/scanner/marketScanner.js
 * 
 * 🎯 موتور اسکنر اسکالپ ساختارمحور (Human-Like Institutional Liquidity Hunter)
 * 
 * 👁 منطق انسانی پرایس‌اکشن:
 * ۱. هانت نقدینگی ماژور (Liquidity Sweep): نفوذ فیک به زیر کف/سقف ۱۵ دقیقه و بازپس‌گیری پرقدرت.
 * ۲. تاییدیه مومنتوم و حجم ۵ دقیقه: کندل شکست باید بدنه پرقدرت و حجم معنادار داشته باشد (نه نوسان بی‌جان).
 * ۳. حد ضرر ساختاری امن: دقیقاً پشت شدوی هانت نقدینگی (خارج از دسترس نویز بازار).
 * ۴. تارگت فرانت‌ران (Front-Running): خروج ۱۰۰٪ نقد روی ۷۵٪ مسیر به سوی نقدینگی ماژور مقابل.
 * ۵. سقف همزمان پوزیشن‌ها: تمرکز حداکثری روی ۱ تا ۳ ستاپ برتر و عدم باز کردن پوزیشن‌های متعدد.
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
 * محاسبه نوسان ذاتی (ATR)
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
 * شناسایی پیوت‌های معنادار ۱۵ دقیقه (استخرهای نقدینگی که استاپ تریدرهای خرد آنجاست)
 */
function findInstitutionalSwings(candles) {
  const highs = [];
  const lows = [];

  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    const isHigh = c.high > candles[i - 1].high && c.high > candles[i - 2].high &&
                   c.high > candles[i + 1].high && c.high > candles[i + 2].high;
    const isLow = c.low < candles[i - 1].low && c.low < candles[i - 2].low &&
                  c.low < candles[i + 1].low && c.low < candles[i + 2].low;

    if (isHigh) highs.push({ price: c.high, index: i, time: c.time });
    if (isLow) lows.push({ price: c.low, index: i, time: c.time });
  }

  return { highs, lows };
}

/**
 * ۱. ارزیابی رژیم و نبض ۵ دقیقه‌ای بیت‌کوین (BTC Human Shield)
 */
export async function getBtcRegime() {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '15m', 50),
      fetchCandles(BTC_SYMBOL, '5m', 30)
    ]);

    if (!c15m || !c15m.length || !c5m || !c5m.length) {
      throw new Error('BTC candle stream unavailable');
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const atr5m = calculateDynamicAtr(c5m, 10);

    const candleBody = Math.abs(last5m.close - last5m.open);
    const isExtremeExpansion = candleBody > (atr5m * 2.2);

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
    console.warn('[BTC Shield] Fallback active:', err.message);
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
 * ۲. واکاوی عمیق یک نماد با الگوی شکار نقدینگی پرایس‌اکشن
 */
async function evaluateScalpSymbol(symbol, btcRegime) {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(symbol, '15m', 50),
      fetchCandles(symbol, '5m', 40)
    ]);

    if (!c15m || c15m.length < 30 || !c5m || c5m.length < 25) {
      return null;
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const prev5m = c5m[c5m.length - 2];
    const atr5m = calculateDynamicAtr(c5m, 14);

    if (atr5m <= 0 || currentPrice <= 0) return null;

    // استخراج استخرهای نقدینگی ۱۵ دقیقه
    const swings15m = findInstitutionalSwings(c15m.slice(0, -1));
    const swings5m = findInstitutionalSwings(c5m.slice(0, -1));

    // محاسبه میانگین حجم ۲۰ کندل ۵ دقیقه اخیر
    const avgVol5m = c5m.slice(-20, -1).reduce((s, c) => s + Number(c.volume || 0), 0) / 19;
    const hasGoodVolume = Number(last5m.volume || 0) >= (avgVol5m * 1.15);

    let signal = null;

    // =========================================================================
    // ستاپ خرید (LONG): هانت کف ۱۵ دقیقه + بازپس‌گیری و شلیک با حجم ۵ دقیقه
    // =========================================================================
    if (btcRegime.safeForLong && swings15m.lows.length > 0) {
      // پیدا کردن کف ماژوری که قیمت به محدوده آن نفوذ کرده است
      const recentLows = swings15m.lows.slice(-3);
      const sweptLow = recentLows.find(l => {
        // آیا در ۸ کندل اخیر کف لمس یا شدو شده و قیمت اکنون بالای آن بسته شده است؟
        const recentCandles = c15m.slice(-8);
        const minLow = Math.min(...recentCandles.map(c => c.low));
        return minLow <= l.price && currentPrice > l.price;
      });

      if (sweptLow) {
        // شناسایی بیس پرتاب ۵ دقیقه
        const baseCandles5m = c5m.slice(-6, -1);
        const baseHigh = Math.max(...baseCandles5m.map(c => Math.max(c.open, c.close)));
        const baseLowestWick = Math.min(...c5m.slice(-8).map(c => c.low));

        // تاییدیه ورود انسان: کلوز کندل ۵ دقیقه بالای بیس فشردگی + همراهی حجم
        const isBullishBreakout = last5m.close > baseHigh && last5m.close > last5m.open && hasGoodVolume;

        if (isBullishBreakout) {
          // استخر نقدینگی هدف (نزدیک‌ترین سقف ۱۵ یا ۵ دقیقه)
          const upperLevels = swings15m.highs.map(h => h.price)
            .concat(swings5m.highs.map(h => h.price))
            .filter(p => p > currentPrice + (atr5m * 0.8));

          const targetResistance = upperLevels.length > 0 ? Math.min(...upperLevels) : currentPrice + (atr5m * 3.5);

          // استاپ ساختاری حقیقی: زیر شدوی هانت کف (خارج از نویز بازار)
          const structuralStop = Number((Math.min(baseLowestWick, sweptLow.price) - (atr5m * 0.2)).toFixed(6));

          // تک‌تارگت پیش‌دستانه: خروج ۱۰۰٪ نقد روی ۷۵٪ مسیر مقاومت
          const totalDistance = targetResistance - currentPrice;
          const singleTp = Number((currentPrice + (totalDistance * 0.75)).toFixed(6));

          const risk = currentPrice - structuralStop;
          const reward = singleTp - currentPrice;

          // شرط عقلانی تریدر انسان: ریوارد باید حداقل ۱.۳ برابر ریسک باشد
          if (risk > 0 && reward >= (risk * 1.3)) {
            const targetGainPct = Number(((reward / currentPrice) * 100).toFixed(2));
            const stopDistancePct = Number(((risk / currentPrice) * 100).toFixed(2));
            const rr = Number((reward / risk).toFixed(1));

            const entryMin = Number((currentPrice - (atr5m * 0.1)).toFixed(6));
            const entryMax = Number((currentPrice + (atr5m * 0.1)).toFixed(6));
            const nowIso = new Date().toISOString();
            const nowPersian = getPersianTimeStr();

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
              confidence: 92,
              setupType: 'LIQUIDITY_SWEEP_LONG',
              holdingTimeExpected: '۱۵ تا ۶۰ دقیقه',
              createdAt: nowIso,
              timePersian: nowPersian,
              whaleTrap: `شکار نقدینگی کف ${sweptLow.price} تکمیل شد؛ شلیک نهنگ با هدف مقاومت ${targetResistance}`,
              timeline: [
                {
                  timestamp: nowIso,
                  timePersian: nowPersian,
                  titlePersian: '⚡️ شکار نقدینگی و صدور سیگنال خرید (LONG)',
                  desc: `ورود در نرخ ${currentPrice} با استاپ محافظتی زیر کف هانت در ${structuralStop} و تارگت فرانت‌ران در ${singleTp}.`
                }
              ]
            };
          }
        }
      }
    }

    // =========================================================================
    // ستاپ فروش (SHORT): هانت سقف ۱۵ دقیقه + ریزش پرحجم و پرشتاب ۵ دقیقه
    // =========================================================================
    if (!signal && btcRegime.safeForShort && swings15m.highs.length > 0) {
      const recentHighs = swings15m.highs.slice(-3);
      const sweptHigh = recentHighs.find(h => {
        const recentCandles = c15m.slice(-8);
        const maxHigh = Math.max(...recentCandles.map(c => c.high));
        return maxHigh >= h.price && currentPrice < h.price;
      });

      if (sweptHigh) {
        const baseCandles5m = c5m.slice(-6, -1);
        const baseLow = Math.min(...baseCandles5m.map(c => Math.min(c.open, c.close)));
        const baseHighestWick = Math.max(...c5m.slice(-8).map(c => c.high));

        const isBearishBreakdown = last5m.close < baseLow && last5m.close < last5m.open && hasGoodVolume;

        if (isBearishBreakdown) {
          const lowerLevels = swings15m.lows.map(l => l.price)
            .concat(swings5m.lows.map(l => l.price))
            .filter(p => p < currentPrice - (atr5m * 0.8));

          const targetSupport = lowerLevels.length > 0 ? Math.max(...lowerLevels) : currentPrice - (atr5m * 3.5);

          // استاپ ساختاری حقیقی: بالای شدوی هانت سقف
          const structuralStop = Number((Math.max(baseHighestWick, sweptHigh.price) + (atr5m * 0.2)).toFixed(6));

          const totalDistance = currentPrice - targetSupport;
          const singleTp = Number((currentPrice - (totalDistance * 0.75)).toFixed(6));

          const risk = structuralStop - currentPrice;
          const reward = currentPrice - singleTp;

          if (risk > 0 && reward >= (risk * 1.3)) {
            const targetGainPct = Number(((reward / currentPrice) * 100).toFixed(2));
            const stopDistancePct = Number(((risk / currentPrice) * 100).toFixed(2));
            const rr = Number((reward / risk).toFixed(1));

            const entryMin = Number((currentPrice - (atr5m * 0.1)).toFixed(6));
            const entryMax = Number((currentPrice + (atr5m * 0.1)).toFixed(6));
            const nowIso = new Date().toISOString();
            const nowPersian = getPersianTimeStr();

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
              confidence: 92,
              setupType: 'LIQUIDITY_SWEEP_SHORT',
              holdingTimeExpected: '۱۵ تا ۶۰ دقیقه',
              createdAt: nowIso,
              timePersian: nowPersian,
              whaleTrap: `به دام افتادن خریداران در سقف ${sweptHigh.price}؛ ریزش سنگین نهنگ با هدف حمایت ${targetSupport}`,
              timeline: [
                {
                  timestamp: nowIso,
                  timePersian: nowPersian,
                  titlePersian: '⚡️ شکار نقدینگی و صدور سیگنال فروش (SHORT)',
                  desc: `ورود در نرخ ${currentPrice} با استاپ محافظتی بالای سقف هانت در ${structuralStop} و تارگت فرانت‌ران در ${singleTp}.`
                }
              ]
            };
          }
        }
      }
    }

    return signal;
  } catch (err) {
    return null;
  }
}

/**
 * ۳. اسکن هدفمند بازار با تمرکز بر گلچین بهترین ستاپ‌ها
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Scanning liquid futures tickers for True Liquidity Sweeps...');

  let tickers = [];
  try {
    tickers = await fetchTickers();
  } catch (e) {
    console.error('Failed to fetch tickers:', e.message);
    tickers = [];
  }

  // انتخاب ۵۰ ارز با بالاترین حجم واقعی معاملات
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

  console.log(`Evaluating Institutional Structure on ${candidates.length} liquid pairs...`);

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
        console.log(`>>> [True Liquidity Sweep Found] ${res.symbol} (${res.direction}) R:R=${res.rrRatio} | Entry: ${res.entryPrice} | TP: ${res.singleTp} | SL: ${res.structuralStop}`);
      }
    }

    await sleep(60);
  }

  // گلچین حداکثر ۲ ستاپ برتر با بالاترین نسبت سود به ریسک (تمرکز انسانی)
  signals.sort((a, b) => b.rrRatio - a.rrRatio);
  const bestPicks = signals.slice(0, 2);

  console.log(`>>> Scan finished in ${Date.now() - startTime}ms. High-Conviction setups: ${bestPicks.length}`);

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
    signalsCount: bestPicks.length,
    signals: bestPicks,
    topOpportunities: bestPicks
  };
}
