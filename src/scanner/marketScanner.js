/**
 * src/scanner/marketScanner.js
 * 
 * موتور عملیاتی کشف ردپای نهنگ و استخرهای نقدینگی
 * مبتنی بر روانشناسی ناامیدی، همگامی/واگرایی با بیت‌کوین و تله‌های تکراری بازارگردان
 */

import { fetchCandles, fetchTickers } from '../services/gate.js';
import { analyzeBtcCommander } from '../analysis/btcCommander.js';
import { analyzeSynchrony } from '../analysis/synchronyMap.js';

const BTC_SYMBOL = 'BTC_USDT';

/**
 * دریافت وضعیت ساختاری و اتاق فرمان بیت‌کوین
 */
export async function getBtcRegime() {
  try {
    const [c1h, c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '1h', 100),
      fetchCandles(BTC_SYMBOL, '15m', 100),
      fetchCandles(BTC_SYMBOL, '5m', 100)
    ]);

    const commander = await analyzeBtcCommander(c1h, c15m, c5m);

    let change6h = 0;
    if (c1h && c1h.length >= 7) {
      const pStart = c1h[c1h.length - 7].close;
      const pEnd = c1h[c1h.length - 1].close;
      if (pStart > 0) {
        change6h = Number((((pEnd - pStart) / pStart) * 100).toFixed(2));
      }
    }

    const currentPrice = c15m && c15m.length > 0 ? c15m[c15m.length - 1].close : 0;

    // فیلتر هوشمند صدور مجوز لانگ/شورت بر اساس جهت سوخت نقدینگی نهنگ در BTC
    let safeForLong = true;
    let safeForShort = true;

    if (commander.fuelDirection === 'SEEK_DOWN_LIQUIDITY' && commander.confidence >= 70) {
      safeForLong = false;
    }
    if (commander.fuelDirection === 'SEEK_UP_LIQUIDITY' && commander.confidence >= 70) {
      safeForShort = false;
    }

    return {
      symbol: BTC_SYMBOL,
      price: currentPrice,
      trend: commander.phase || 'RANGE',
      change6h,
      safeForLong,
      safeForShort,
      commander,
      rawCandles: { c1h, c15m }
    };
  } catch (err) {
    console.error('Error computing BTC regime:', err.message);
    return {
      symbol: BTC_SYMBOL,
      price: 0,
      trend: 'RANGE',
      change6h: 0,
      safeForLong: true,
      safeForShort: true,
      commander: null,
      rawCandles: { c1h: [], c15m: [] }
    };
  }
}

/**
 * یافتن سطوح کلیدی (پیوت‌های سووینگ ماژور)
 */
function findPivots(candles, wing = 3) {
  const highs = [];
  const lows = [];

  for (let i = wing; i < candles.length - wing; i++) {
    const cHigh = candles[i].high;
    const cLow = candles[i].low;

    let isHigh = true;
    let isLow = true;

    for (let j = i - wing; j <= i + wing; j++) {
      if (j === i) continue;
      if (candles[j].high >= cHigh) isHigh = false;
      if (candles[j].low <= cLow) isLow = false;
    }

    if (isHigh) highs.push({ index: i, price: cHigh, candle: candles[i] });
    if (isLow) lows.push({ index: i, price: cLow, candle: candles[i] });
  }

  return { highs, lows };
}

/**
 * محاسبه ATR ساختاری
 */
function calculateAtr(candles, period = 14) {
  if (!candles || candles.length < period + 1) return 0;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const prevC = candles[i - 1].close;
    sum += Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
  }
  return sum / period;
}

/**
 * کالبدشکافی رفتار یک جفت‌ارز و کشف تله‌های بازارگردان
 */
async function evaluateSymbol(symbol, btcRegime) {
  try {
    const [c15m, c1h] = await Promise.all([
      fetchCandles(symbol, '15m', 90),
      fetchCandles(symbol, '1h', 70)
    ]);

    if (!c15m || c15m.length < 45 || !c1h || c1h.length < 25) {
      return null;
    }

    const currentPrice = c15m[c15m.length - 1].close;
    const currentCandle = c15m[c15m.length - 1];
    const atr = calculateAtr(c15m, 14);

    // ۱. بررسی همگامی و شتاب با بیت‌کوین
    const btc15m = btcRegime?.rawCandles?.c15m || [];
    const synchrony = analyzeSynchrony(c15m, btc15m, btcRegime?.commander);

    // ۲. استخراج پیوت‌های ساختاری برای کشف نقدینگی استاپ‌ها
    const pivots15m = findPivots(c15m.slice(0, -1), 3);
    const pivots1h = findPivots(c1h.slice(0, -1), 2);

    let signal = null;

    // =========================================================================
    // ستاپ ۱: شکار لانگ در نقطه اوج ناامیدی و انباشت مخفی نهنگ (Despair Purge & Reclaim)
    // =========================================================================
    const recentLows = pivots15m.lows.slice(-4);
    if (recentLows.length >= 1 && btcRegime.safeForLong) {
      const keyLow = recentLows.reduce((min, p) => p.price < min.price ? p : min, recentLows[0]);

      // بررسی فرکتال: آیا در ۱۰ کندل اخیر، کف کلیدی شکسته شده (استاپ‌ها زده شده) و قیمت مجدد بالای آن تثبیت شده؟
      const scanWindow = c15m.slice(-10);
      const lowestInWindow = Math.min(...scanWindow.map(c => c.low));
      const hasSweptKeyLow = lowestInWindow < keyLow.price;
      const isConsolidatingAbove = currentCandle.close >= keyLow.price && currentCandle.low >= keyLow.price * 0.995;

      // شرط طلایی: بیت‌کوین ضعیف بوده ولی این ارز شتاب مثبت گرفته یا حاضر به ریزش بیشتر نشده
      const whaleAbsorbing = synchrony.relativeAcceleration > 0 || synchrony.whaleDivergence?.type === 'BULLISH_ABSORPTION' || synchrony.holdingFloorWhileBtcDumps;

      if (hasSweptKeyLow && isConsolidatingAbove && whaleAbsorbing) {
        // استاپ ساختاری: زیر کمترین شدوی هانت‌شده (نقطه ابطال تحلیل نهنگ) منهای مقداری بافر ATR
        const structuralStop = Number((lowestInWindow - (atr * 0.3)).toFixed(6));
        const risk = currentPrice - structuralStop;

        if (risk > 0 && (risk / currentPrice) <= 0.055 && (risk / currentPrice) >= 0.006) {
          // تارگت‌ها بر مبنای استخرهای نقدینگی سقف (سقف‌های دست‌نخورده ۱ ساعته)
          const targetPools = pivots1h.highs.filter(h => h.price > currentPrice).map(h => h.price);
          const tp1 = targetPools.length > 0 ? targetPools[0] : Number((currentPrice + (risk * 2.0)).toFixed(6));
          const tp2 = targetPools.length > 1 ? targetPools[1] : Number((currentPrice + (risk * 3.4)).toFixed(6));
          const tp3 = Number((currentPrice + (risk * 5.0)).toFixed(6));

          const rr = (tp1 - currentPrice) / risk;

          if (rr >= 1.5) {
            signal = {
              symbol,
              direction: 'LONG',
              entryPrice: currentPrice,
              stopLoss: structuralStop,
              tp1,
              tp2,
              tp3,
              riskRewardRatio: Number(rr.toFixed(2)),
              confidence: Math.min(96, Math.round(75 + (synchrony.relativeAcceleration > 0 ? 12 : 0) + (synchrony.whaleDivergence?.detected ? 8 : 0))),
              setupType: 'DESPAIR_PURGE_ACCUMULATION',
              whaleTrap: `شکار فروشندگان در کف ${keyLow.price}؛ جمع‌آوری استاپ‌ها و بازپس‌گیری پرقدرت سطح`,
              evidence: [
                `استاپ‌های خرد زیر کف ${keyLow.price} در شدوی $${lowestInWindow} بلعیده شد`,
                `شتاب چرخش نسبت به بیت‌کوین مثبت است (+${synchrony.relativeAcceleration}%)`,
                synchrony.whaleDivergence?.description || 'مقاومت مستقل در برابر لگ نزولی BTC'
              ],
              synchrony,
              timestamp: Date.now()
            };
          }
        }
      }
    }

    // =========================================================================
    // ستاپ ۲: پرواز چراغ‌خاموش در رکود بازار (Decoupled Stealth Mark-up)
    // =========================================================================
    if (!signal && btcRegime.safeForLong && synchrony.whaleDivergence?.type === 'DECOUPLED_IGNITION') {
      const structuralStop = Number((currentCandle.low - (atr * 0.5)).toFixed(6));
      const risk = currentPrice - structuralStop;

      if (risk > 0 && (risk / currentPrice) <= 0.045) {
        const tp1 = Number((currentPrice + (risk * 2.2)).toFixed(6));
        const tp2 = Number((currentPrice + (risk * 3.6)).toFixed(6));
        const tp3 = Number((currentPrice + (risk * 5.2)).toFixed(6));

        signal = {
          symbol,
          direction: 'LONG',
          entryPrice: currentPrice,
          stopLoss: structuralStop,
          tp1,
          tp2,
          tp3,
          riskRewardRatio: 2.2,
          confidence: 88,
          setupType: 'DECOUPLED_STEALTH',
          whaleTrap: 'حرکت تکی چراغ‌خاموش؛ انباشت در سکوت کامل و جدا شدن مسیر از بازار عمومی',
          evidence: [
            'بیت‌کوین در رکود به سر می‌برد اما این ارز شتاب حجم و سرعت مستقل گرفته است',
            `سرعت نسبی: +${synchrony.relativeVelocity}% | شتاب: +${synchrony.relativeAcceleration}%`,
            'ورود به دور از هیاهو و تعقیب نقدینگی سقف‌ها'
          ],
          synchrony,
          timestamp: Date.now()
        };
      }
    }

    // =========================================================================
    // ستاپ ۳: شکار شورت در تله گاوی سقف و اوج طمع (Bull Trap & Distribution)
    // =========================================================================
    const recentHighs = pivots15m.highs.slice(-4);
    if (!signal && recentHighs.length >= 1 && btcRegime.safeForShort) {
      const keyHigh = recentHighs.reduce((max, p) => p.price > max.price ? p : max, recentHighs[0]);

      const scanWindow = c15m.slice(-10);
      const highestInWindow = Math.max(...scanWindow.map(c => c.high));
      const hasSweptKeyHigh = highestInWindow > keyHigh.price;
      const isRejectingBelow = currentCandle.close <= keyHigh.price;

      const whaleDistributing = synchrony.relativeAcceleration < 0 || synchrony.whaleDivergence?.type === 'BEARISH_DISTRIBUTION';

      if (hasSweptKeyHigh && isRejectingBelow && whaleDistributing) {
        const structuralStop = Number((highestInWindow + (atr * 0.3)).toFixed(6));
        const risk = structuralStop - currentPrice;

        if (risk > 0 && (risk / currentPrice) <= 0.055 && (risk / currentPrice) >= 0.006) {
          const targetPools = pivots1h.lows.filter(l => l.price < currentPrice).map(l => l.price);
          const tp1 = targetPools.length > 0 ? targetPools[0] : Number((currentPrice - (risk * 2.0)).toFixed(6));
          const tp2 = targetPools.length > 1 ? targetPools[1] : Number((currentPrice - (risk * 3.4)).toFixed(6));
          const tp3 = Number((currentPrice - (risk * 5.0)).toFixed(6));

          const rr = (currentPrice - tp1) / risk;

          if (rr >= 1.5) {
            signal = {
              symbol,
              direction: 'SHORT',
              entryPrice: currentPrice,
              stopLoss: structuralStop,
              tp1,
              tp2,
              tp3,
              riskRewardRatio: Number(rr.toFixed(2)),
              confidence: Math.min(95, Math.round(75 + (synchrony.relativeAcceleration < 0 ? 12 : 0))),
              setupType: 'BULL_TRAP_DISTRIBUTION',
              whaleTrap: `به دام انداختن خریداران هیجانی بالای سقف ${keyHigh.price} و تخلیه اردرها`,
              evidence: [
                `نقدینگی بالای سطح ${keyHigh.price} در شدوی $${highestInWindow} فعال و پس‌زده شد`,
                `شتاب خروج پول نسبت به بیت‌کوین منفی است (${synchrony.relativeAcceleration}%)`,
                'ناتوانی خریداران خرد در تثبیت بالای مقاومت'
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
 * اسکن عمیق بازار فیوچرز Gate.io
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

  const filteredTickers = (Array.isArray(tickers) ? tickers : [])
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
    .filter(t => t.symbol && t.symbol.endsWith('_USDT') && t.symbol !== BTC_SYMBOL)
    .filter(t => t.volumeUsd >= 1000000)
    .sort((a, b) => b.volumeUsd - a.volumeUsd)
    .slice(0, 50);

  console.log(`Analyzing ${filteredTickers.length} liquid pairs for whale accumulation / traps...`);

  const signals = [];
  const batchSize = 5;

  for (let i = 0; i < filteredTickers.length; i += batchSize) {
    const batch = filteredTickers.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(item => evaluateSymbol(item.symbol, btcRegime))
    );

    for (const res of results) {
      if (res) signals.push(res);
    }
  }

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
