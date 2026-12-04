/**
 * marketScanner.js
 * 
 * موتور اسکنر بازار با منطق شکار ردپای نهنگ و تله‌های نقدینگی.
 * ترکیب داده‌های BTC Commander و Synchrony Map برای ورود چراغ‌خاموش در کنار بازارگردان.
 */

import { fetchCandles, fetchTickers, fetchContracts } from '../services/gate.js';
import { analyzeBtcCommander } from '../analysis/btcCommander.js';
import { analyzeSynchrony } from '../analysis/synchronyMap.js';

const BTC_SYMBOL = 'BTC_USDT';

/**
 * دریافت و محاسبه وضعیت ساختاری و رژیم حرکتی بیت‌کوین
 */
export async function getBtcRegime() {
  try {
    const [c1h, c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '1h', 100),
      fetchCandles(BTC_SYMBOL, '15m', 100),
      fetchCandles(BTC_SYMBOL, '5m', 100)
    ]);

    const commander = analyzeBtcCommander(c1h, c15m, c5m);

    // محاسبه تغییرات قیمت ۶ ساعته جهت هماهنگی با لاگ‌های قبلی
    let change6h = 0;
    if (c1h && c1h.length >= 7) {
      const pStart = c1h[c1h.length - 7].close;
      const pEnd = c1h[c1h.length - 1].close;
      if (pStart > 0) {
        change6h = Number((((pEnd - pStart) / pStart) * 100).toFixed(2));
      }
    }

    const currentPrice = c15m && c15m.length > 0 ? c15m[c15m.length - 1].close : 0;

    // تشخیص ایمن بودن برای لانگ یا شورت بر اساس تله‌ها و فاز فرمانده
    let safeForLong = true;
    let safeForShort = true;

    if (commander.fuelDirection === 'SEEK_DOWN_LIQUIDITY' || commander.phase === 'PURGE_DOWN' || commander.phase === 'DISTRIBUTION') {
      safeForLong = false;
    }
    if (commander.fuelDirection === 'SEEK_UP_LIQUIDITY' || commander.phase === 'PURGE_UP' || commander.phase === 'ACCUMULATION') {
      safeForShort = false;
    }

    return {
      symbol: BTC_SYMBOL,
      price: currentPrice,
      trend: commander.phase,
      change6h,
      safeForLong,
      safeForShort,
      commander,
      rawCandles: {
        c1h,
        c15m
      }
    };
  } catch (err) {
    console.error('Error computing BTC regime:', err.message);
    return {
      symbol: BTC_SYMBOL,
      price: 0,
      trend: 'NEUTRAL',
      change6h: 0,
      safeForLong: true,
      safeForShort: true,
      commander: null,
      rawCandles: { c1h: [], c15m: [] }
    };
  }
}

/**
 * یافتن سقف‌ها و کف‌های پیوت سووینگ (Swing Highs / Lows)
 */
function findPivots(candles, left = 3, right = 3) {
  const highs = [];
  const lows = [];

  for (let i = left; i < candles.length - right; i++) {
    const currentHigh = candles[i].high;
    const currentLow = candles[i].low;

    let isHigh = true;
    let isLow = true;

    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (candles[j].high >= currentHigh) isHigh = false;
      if (candles[j].low <= currentLow) isLow = false;
    }

    if (isHigh) highs.push({ index: i, price: currentHigh, candle: candles[i] });
    if (isLow) lows.push({ index: i, price: currentLow, candle: candles[i] });
  }

  return { highs, lows };
}

/**
 * محاسبه میانگین دامنه نوسان واقعی (ATR) برای اعتبارسنجی فرار از نویز
 */
function calculateAtr(candles, period = 14) {
  if (!candles || candles.length < period + 1) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const prevC = candles[i - 1].close;
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

/**
 * ارزیابی یک جفت‌ارز خاص بر اساس الگوهای نقدینگی و واگرایی شتاب با بیت‌کوین
 */
async function evaluateSymbol(symbol, btcRegime) {
  try {
    const [c15m, c1h] = await Promise.all([
      fetchCandles(symbol, '15m', 80),
      fetchCandles(symbol, '1h', 60)
    ]);

    if (!c15m || c15m.length < 40 || !c1h || c1h.length < 20) {
      return null;
    }

    const currentCandle = c15m[c15m.length - 1];
    const prevCandle = c15m[c15m.length - 2];
    const currentPrice = currentCandle.close;

    // ۱. ارزیابی همگامی و شتاب با بیت‌کوین
    const btc15m = btcRegime.rawCandles.c15m || [];
    const synchrony = analyzeSynchrony(c15m, btc15m, btcRegime.commander);

    const pivots = findPivots(c15m.slice(0, -1), 3, 3);
    const atr = calculateAtr(c15m, 14);

    let signal = null;

    // ==========================================
    // سناریو الف: شکار لانگ بر مبنای انباشت و تله خرسی
    // ==========================================
    if (pivots.lows.length >= 2) {
      const recentLows = pivots.lows.slice(-3);
      const lowestPivot = recentLows.reduce((min, p) => p.price < min.price ? p : min, recentLows[0]);

      // شرط تله نقدینگی: قیمت به زیر کف پیوت نفوذ کرده (استاپ‌ها خورده) و کندل به بالای سطح بازگشته است
      const didSweepLow = (prevCandle.low < lowestPivot.price || currentCandle.low < lowestPivot.price);
      const reclaimed = currentCandle.close > lowestPivot.price && prevCandle.close >= lowestPivot.price * 0.998;

      // بررسی شتاب مثبت یا مقاومت در برابر ریزش بیت‌کوین
      const absorption = synchrony.whaleDivergence.type === 'BULLISH_ABSORPTION' || synchrony.readyForPump || synchrony.relativeAcceleration > 0.02;

      if (didSweepLow && reclaimed && absorption && btcRegime.safeForLong) {
        const sweepLowPrice = Math.min(prevCandle.low, currentCandle.low, lowestPivot.price);
        const stopLoss = Number((sweepLowPrice - (atr * 0.35)).toFixed(6));
        const risk = currentPrice - stopLoss;

        if (risk > 0 && (risk / currentPrice) <= 0.055) { // ریسک ساختاری معقول
          // اهداف بر اساس استخرهای نقدینگی پیوت‌های سقف
          const recentHighs = pivots.highs.filter(h => h.price > currentPrice).map(h => h.price);
          const tp1 = recentHighs.length > 0 ? recentHighs[0] : Number((currentPrice + (risk * 2.1)).toFixed(6));
          const tp2 = recentHighs.length > 1 ? recentHighs[1] : Number((currentPrice + (risk * 3.5)).toFixed(6));
          const tp3 = Number((currentPrice + (risk * 5.2)).toFixed(6));

          const rr = (tp1 - currentPrice) / risk;

          if (rr >= 1.6) {
            signal = {
              symbol,
              direction: 'LONG',
              entryPrice: currentPrice,
              stopLoss,
              tp1,
              tp2,
              tp3,
              riskRewardRatio: Number(rr.toFixed(2)),
              confidence: Math.min(95, Math.round(synchrony.syncScore + 15)),
              setupType: 'SWEEP_AND_RECLAIM_ACCUMULATION',
              whaleTrap: 'خرسی خرد به دام افتاد؛ جذب نقدینگی کف همزمان با شتاب مثبت',
              evidence: [
                `استاپ‌های خرد زیر سطح ${lowestPivot.price} جاروب شدند و قیمت سریعاً بازپس‌گرفته شد`,
                `شتاب نسبی حرکت نسبت به بیت‌کوین: ${synchrony.relativeAcceleration}%`,
                synchrony.whaleDivergence.description
              ],
              synchrony,
              timestamp: Date.now()
            };
          }
        }
      }
    }

    // ==========================================
    // سناریو ب: شکار شورت بر مبنای توزیع و تله گاوی
    // ==========================================
    if (!signal && pivots.highs.length >= 2) {
      const recentHighs = pivots.highs.slice(-3);
      const highestPivot = recentHighs.reduce((max, p) => p.price > max.price ? p : max, recentHighs[0]);

      // سویپ سقف و رد شدن بازگشتی به داخل محدوده
      const didSweepHigh = (prevCandle.high > highestPivot.price || currentCandle.high > highestPivot.price);
      const rejected = currentCandle.close < highestPivot.price;

      const distribution = synchrony.whaleDivergence.type === 'BEARISH_DISTRIBUTION' || synchrony.relativeAcceleration < -0.02;

      if (didSweepHigh && rejected && distribution && btcRegime.safeForShort) {
        const sweepHighPrice = Math.max(prevCandle.high, currentCandle.high, highestPivot.price);
        const stopLoss = Number((sweepHighPrice + (atr * 0.35)).toFixed(6));
        const risk = stopLoss - currentPrice;

        if (risk > 0 && (risk / currentPrice) <= 0.055) {
          const recentLows = pivots.lows.filter(l => l.price < currentPrice).map(l => l.price);
          const tp1 = recentLows.length > 0 ? recentLows[0] : Number((currentPrice - (risk * 2.1)).toFixed(6));
          const tp2 = recentLows.length > 1 ? recentLows[1] : Number((currentPrice - (risk * 3.5)).toFixed(6));
          const tp3 = Number((currentPrice - (risk * 5.2)).toFixed(6));

          const rr = (currentPrice - tp1) / risk;

          if (rr >= 1.6) {
            signal = {
              symbol,
              direction: 'SHORT',
              entryPrice: currentPrice,
              stopLoss,
              tp1,
              tp2,
              tp3,
              riskRewardRatio: Number(rr.toFixed(2)),
              confidence: Math.min(95, Math.round(85 + (synchrony.beta > 1 ? 5 : 0))),
              setupType: 'TURTLE_SOUP_DISTRIBUTION',
              whaleTrap: 'خریداران حریص در سقف گیر افتادند؛ عدم پذیرش قیمت بالای مقاومت',
              evidence: [
                `نقدینگی بالای سطح ${highestPivot.price} برداشته شد و فروش سنگین صورت گرفت`,
                `شتاب نسبی به سمت منفی سقوط کرد: ${synchrony.relativeAcceleration}%`,
                synchrony.whaleDivergence.description
              ],
              synchrony,
              timestamp: Date.now()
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
 * اسکن کامل بازار با استفاده از فیلترهای ضد دستکاری
 * 
 * @param {Object} btcRegime تحلیل رژیم بیت‌کوین
 * @returns {Object} گزارش نهایی اسکن برای ثبت و نمایش
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Fetching tickers and active contracts from Gate.io...');

  let tickers = [];
  try {
    tickers = await fetchTickers();
  } catch (e) {
    console.error('Failed to fetch tickers:', e.message);
    tickers = [];
  }

  // انتخاب ارزهای USDT با نقدینگی کافی برای جلوگیری از اسلیپیج
  const filteredTickers = tickers
    .filter(t => t.name.endsWith('_USDT') && t.name !== BTC_SYMBOL)
    .filter(t => (t.volume_24h_quote || t.volume24hUsd || 0) >= 1500000) // حداقل ۱.۵ میلیون دلار حجم ۲۴ ساعته
    .sort((a, b) => (b.volume_24h_quote || 0) - (a.volume_24h_quote || 0))
    .slice(0, 45); // تمرکز عمیق بر ۴۵ ارز برتر بازار

  console.log(`Analyzing ${filteredTickers.length} liquid candidate pairs for institutional manipulation setups...`);

  const signals = [];

  // اسکن دسته‌ای با کنترل فشار روی شبکه
  const batchSize = 5;
  for (let i = 0; i < filteredTickers.length; i += batchSize) {
    const batch = filteredTickers.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(item => evaluateSymbol(item.name, btcRegime))
    );

    for (const res of results) {
      if (res) {
        signals.push(res);
      }
    }
  }

  // مرتب‌سازی سیگنال‌ها بر اساس نسبت R:R و میزان اطمینان
  signals.sort((a, b) => (b.confidence * b.riskRewardRatio) - (a.confidence * a.riskRewardRatio));

  return {
    timestamp: new Date().toISOString(),
    executionDurationMs: Date.now() - startTime,
    btcRegime: {
      price: btcRegime.price,
      phase: btcRegime.trend,
      change6h: btcRegime.change6h,
      fuelDirection: btcRegime.commander ? btcRegime.commander.fuelDirection : 'NEUTRAL'
    },
    universeCount: tickers.length,
    scannedCount: filteredTickers.length,
    signalsCount: signals.length,
    signals,
    topOpportunities: signals.slice(0, 5)
  };
}
