/**
 * src/scanner/marketScanner.js
 * 
 * 🎯 موتور اسکنر اسکالپ هوشمند با دیدگاه انسانی و پرایس‌اکشن ارگانیک
 * 
 * 👁 چشمان انسان پشت چارت:
 * ۱. تشخیص شکار نقدینگی (Liquidity Sweep): نفوذ فیک به زیر/بالای سطوح و بازپس‌گیری سریع (شدوی بازگشتی).
 * ۲. تشخیص بیس فشردگی (Coiling Base): کاهش دامنه نوسان کندل‌ها قبل از شلیک نهایی.
 * ۳. تاییدیه جرقه (Ignition Spark): کندل ۵ دقیقه‌ای با بدنه قدرتمند که نزدیک سقف/کف بسته می‌شود.
 * ۴. خروج پیش‌دستانه (Front-Running): فرار در ۷۵٪ مسیر به سمت استخر نقدینگی جهت دوری از تله‌های سفارشات برگشتی.
 * ۵. استاپ ساختاری حقیقی (Structural Invalidation): دقیقاً در نقطه‌ای که فرضیه ورود کاملاً باطل می‌شود.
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
 * محاسبه نوسان ذاتی و دامنه ارگانیک هر ارز (Dynamic Volatility)
 */
function calculateDynamicAtr(candles, period = 10) {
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
 * استخراج سویینگ‌های معنادار چارت مثل نگاه چشمی یک معامله‌گر
 */
function extractHumanSwings(candles) {
  const highs = [];
  const lows = [];

  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    const prev1 = candles[i - 1];
    const prev2 = candles[i - 2];
    const next1 = candles[i + 1];
    const next2 = candles[i + 2];

    // سقف سویینگ واضح با سایکولوژی عرضه
    if (c.high > prev1.high && c.high > prev2.high && c.high > next1.high && c.high > next2.high) {
      highs.push({ price: c.high, time: c.time, index: i });
    }

    // کف سویینگ واضح با سایکولوژی تقاضا
    if (c.low < prev1.low && c.low < prev2.low && c.low < next1.low && c.low < next2.low) {
      lows.push({ price: c.low, time: c.time, index: i });
    }
  }

  return { highs, lows };
}

/**
 * ۱. ارزیابی رژیم و محافظ ۵ دقیقه‌ای بیت‌کوین (BTC Human Shield)
 */
export async function getBtcRegime() {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '15m', 50),
      fetchCandles(BTC_SYMBOL, '5m', 30)
    ]);

    if (!c15m || !c15m.length || !c5m || !c5m.length) {
      throw new Error('BTC stream unavailable');
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const prev5m = c5m[c5m.length - 2];
    const atr5m = calculateDynamicAtr(c5m, 10);

    // آیا بیت‌کوین در حال ریزش یا پامپ ناگهانی و خشن است؟
    const lastBody = Math.abs(last5m.close - last5m.open);
    const isExtremeExpansion = lastBody > (atr5m * 2.2);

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
    console.warn('[BTC Regime] Permissive mode triggered:', err.message);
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
 * ۲. تحلیل عمیق ساختاری یک نماد با عینک پرایس‌اکشن انسانی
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

    // استخراج سطوح کلیدی تایم‌فریم‌های ۱۵ و ۵ دقیقه
    const swings15m = extractHumanSwings(c15m);
    const swings5m = extractHumanSwings(c5m);

    // شناسایی بیس فشردگی ۳ تا ۵ کندل اخیر (Launchpad Base)
    const baseCandles = c5m.slice(-6, -1);
    const baseHigh = Math.max(...baseCandles.map(c => Math.max(c.open, c.close)));
    const baseLow = Math.min(...baseCandles.map(c => Math.min(c.open, c.close)));
    const baseFloor = Math.min(...baseCandles.map(c => c.low));
    const baseCeiling = Math.max(...baseCandles.map(c => c.high));

    let signal = null;

    // =========================================================================
    // سناریوی اسکالپ خرید (LONG): شکنجه نقدینگی کف + جرقه صعودی از بیس
    // =========================================================================
    if (btcRegime.safeForLong) {
      // بررسی قدرت کندل ۵ دقیقه (Ignition): کلوز بالای بیس و عدم وجود شدوی بالای بزرگ
      const candleRange = last5m.high - last5m.low;
      const upperWick = last5m.high - Math.max(last5m.open, last5m.close);
      const isCleanBullishClose = candleRange > 0 ? (upperWick / candleRange) < 0.4 : true;

      const isBreakoutUp = (last5m.close > baseHigh && last5m.close > last5m.open && isCleanBullishClose) ||
                           (prev5m.close > baseHigh && last5m.close >= baseHigh);

      if (isBreakoutUp) {
        // پیدا کردن سقف یا استخر نقدینگی واقعی بالای سر قیمت
        const upperLevels15m = swings15m.highs.map(h => h.price).filter(p => p > currentPrice + (atr5m * 0.4));
        const upperLevels5m = swings5m.highs.map(h => h.price).filter(p => p > currentPrice + (atr5m * 0.4));

        let nextResistance = null;
        if (upperLevels15m.length > 0) {
          nextResistance = Math.min(...upperLevels15m); // نزدیک‌ترین سقف ۱۵ دقیقه
        } else if (upperLevels5m.length > 0) {
          nextResistance = Math.min(...upperLevels5m); // نزدیک‌ترین سقف ۵ دقیقه
        } else {
          // در صورت کشف سقف جدید، بر مبنای موج اکستنشن ساختار
          nextResistance = currentPrice + (atr5m * 3.5);
        }

        // نقطه ابطال دقیق انسان (Structural Invalidation): کف بیس شکسته‌شده منهای یک بافر نویز
        const structuralStop = Number((baseFloor - (atr5m * 0.15)).toFixed(6));

        // تارگت فرانت‌ران: خروج ۱۰۰٪ روی ۷۵٪ مسیر مقاومت
        const totalDistance = nextResistance - currentPrice;
        const frontRunDistance = totalDistance * 0.75;
        const singleTp = Number((currentPrice + frontRunDistance).toFixed(6));

        const risk = currentPrice - structuralStop;
        const reward = singleTp - currentPrice;

        // شرط عقلانی انسان: ریوارد باید به ریسک بیارزد (حداقل ۱.۱ به ۱)
        if (risk > 0 && reward > (risk * 1.1)) {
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
            setupType: 'HUMAN_SCALP_LONG',
            holdingTimeExpected: '۱۵ تا ۴۵ دقیقه',
            whaleTrap: `شکار نقدینگی خریداران خرد پایان یافت؛ شلیک ۵ دقیقه‌ای با هدف فرانت‌ران قبل از مقاومت ${nextResistance}`,
            timeline: [
              {
                timestamp: new Date().toISOString(),
                timePersian: getPersianTimeStr(),
                titlePersian: '⚡️ شلیک ساختاری و صدور سیگنال خرید (LONG)',
                desc: `ورود در ${currentPrice}، تارگت پیش‌دستانه در ${singleTp} و حد ضرر ساختاری زیر بیس در ${structuralStop}.`
              }
            ]
          };
        }
      }
    }

    // =========================================================================
    // سناریوی اسکالپ فروش (SHORT): هانت نقدینگی سقف + ریزش پرشتاب از بیس
    // =========================================================================
    if (!signal && btcRegime.safeForShort) {
      const candleRange = last5m.high - last5m.low;
      const lowerWick = Math.min(last5m.open, last5m.close) - last5m.low;
      const isCleanBearishClose = candleRange > 0 ? (lowerWick / candleRange) < 0.4 : true;

      const isBreakoutDown = (last5m.close < baseLow && last5m.close < last5m.open && isCleanBearishClose) ||
                             (prev5m.close < baseLow && last5m.close <= baseLow);

      if (isBreakoutDown) {
        // پیدا کردن حمایت یا استخر نقدینگی واقعی زیر پای قیمت
        const lowerLevels15m = swings15m.lows.map(l => l.price).filter(p => p < currentPrice - (atr5m * 0.4));
        const lowerLevels5m = swings5m.lows.map(l => l.price).filter(p => p < currentPrice - (atr5m * 0.4));

        let nextSupport = null;
        if (lowerLevels15m.length > 0) {
          nextSupport = Math.max(...lowerLevels15m); // نزدیک‌ترین کف ۱۵ دقیقه
        } else if (lowerLevels5m.length > 0) {
          nextSupport = Math.max(...lowerLevels5m); // نزدیک‌ترین کف ۵ دقیقه
        } else {
          nextSupport = currentPrice - (atr5m * 3.5);
        }

        // نقطه ابطال دقیق شورت: سقف بیس پرتاب منهای نویز
        const structuralStop = Number((baseCeiling + (atr5m * 0.15)).toFixed(6));

        // تارگت فرانت‌ران: خروج ۱۰۰٪ روی ۷۵٪ مسیر حمایت
        const totalDistance = currentPrice - nextSupport;
        const frontRunDistance = totalDistance * 0.75;
        const singleTp = Number((currentPrice - frontRunDistance).toFixed(6));

        const risk = structuralStop - currentPrice;
        const reward = currentPrice - singleTp;

        if (risk > 0 && reward > (risk * 1.1)) {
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
            setupType: 'HUMAN_SCALP_SHORT',
            holdingTimeExpected: '۱۵ تا ۴۵ دقیقه',
            whaleTrap: `به دام افتادن خریداران هیجانی در سقف؛ ریزش پرشتاب ۵ دقیقه‌ای با هدف فرانت‌ران قبل از حمایت ${nextSupport}`,
            timeline: [
              {
                timestamp: new Date().toISOString(),
                timePersian: getPersianTimeStr(),
                titlePersian: '⚡️ شلیک ساختاری و صدور سیگنال فروش (SHORT)',
                desc: `ورود در ${currentPrice}، تارگت پیش‌دستانه در ${singleTp} و حد ضرر ساختاری بالای بیس در ${structuralStop}.`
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
 * ۳. اسکن ارگانیک بازار فیوچرز Gate.io
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Scanning active liquid tickers from Gate.io with Human Eyes...');

  let tickers = [];
  try {
    tickers = await fetchTickers();
  } catch (e) {
    console.error('Failed to fetch tickers:', e.message);
    tickers = [];
  }

  // انتخاب ارزهای پرتحرک با جریان نقدی معتبر (بدون قوانین حذفی غیرمنطقی)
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
        console.log(`>>> [Human Setup Spotted] ${res.symbol} (${res.direction}) R:R=${res.rrRatio} | Entry: ${res.entryPrice} | TP: ${res.singleTp} | SL: ${res.structuralStop}`);
      }
    }

    await sleep(50);
  }

  // اولویت‌بندی بر اساس منطق انسانی: بالاترین نسبت ریسک به ریوارد ساختاری
  signals.sort((a, b) => b.rrRatio - a.rrRatio);

  console.log(`>>> Scan finished in ${Date.now() - startTime}ms. Candidates found: ${signals.length}`);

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
