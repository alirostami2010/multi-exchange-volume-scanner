/**
 * src/scanner/marketScanner.js
 * 
 * 🎯 موتور اسکنر اسکالپ ساختارمحور (Human-Like Practical Scalp Hunter)
 * - شناسایی روند و مومنتوم ساختار ۱۵ دقیقه
 * - شناسایی لانچ‌پد و شکست/پولبک در تایم‌فریم ۵ دقیقه
 * - تعیین تارگت فرانت‌ران ۷۵٪ قبل از سطوح ماژور
 * - اعتبارسنجی قطعی فاصله استاپ و تارگت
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
 * محاسبه نوسان واقعی (ATR)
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
 * ۱. ارزیابی محافظ بیت‌کوین
 */
export async function getBtcRegime() {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '15m', 40),
      fetchCandles(BTC_SYMBOL, '5m', 25)
    ]);

    if (!c15m || !c15m.length || !c5m || !c5m.length) {
      throw new Error('BTC stream empty');
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const atr5m = calculateDynamicAtr(c5m, 10);

    const candleBody = Math.abs(last5m.close - last5m.open);
    const isViolent5mDrop = (last5m.close < last5m.open) && (candleBody > atr5m * 2.5);
    const isViolent5mPump = (last5m.close > last5m.open) && (candleBody > atr5m * 2.5);

    const pStart = c15m[0].close;
    const change6h = Number((((currentPrice - pStart) / pStart) * 100).toFixed(2));

    return {
      symbol: BTC_SYMBOL,
      price: currentPrice,
      trend: change6h > 1.0 ? 'BULLISH' : (change6h < -1.0 ? 'BEARISH' : 'RANGE'),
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
 * ۲. ارزیابی انسانی یک نماد برای اسکالپ
 */
async function evaluateScalpSymbol(symbol, btcRegime) {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(symbol, '15m', 45),
      fetchCandles(symbol, '5m', 35)
    ]);

    if (!c15m || c15m.length < 25 || !c5m || c5m.length < 20) {
      return null;
    }

    const currentPrice = Number(c5m[c5m.length - 1].close);
    const atr5m = calculateDynamicAtr(c5m, 12);
    if (!currentPrice || atr5m <= 0) return null;

    // محاسبه برآیند ساختار ۱۵ دقیقه
    const high15m = Math.max(...c15m.slice(-15).map(c => c.high));
    const low15m = Math.min(...c15m.slice(-15).map(c => c.low));
    const mid15m = (high15m + low15m) / 2;

    // بررسی بیس ۵ دقیقه (۶ کندل اخیر)
    const baseCandles = c5m.slice(-7, -1);
    const baseHigh = Math.max(...baseCandles.map(c => Math.max(c.open, c.close)));
    const baseLow = Math.min(...baseCandles.map(c => Math.min(c.open, c.close)));
    const baseFloor = Math.min(...baseCandles.map(c => c.low));
    const baseCeiling = Math.max(...baseCandles.map(c => c.high));

    const lastCandle = c5m[c5m.length - 1];
    const prevCandle = c5m[c5m.length - 2];

    let signal = null;

    // =========================================================================
    // ستاپ خرید (LONG): قدرت در ساختار + شکست یا حفظ سقف بیس ۵ دقیقه
    // =========================================================================
    const isBullishMomentum = currentPrice >= mid15m && btcRegime.safeForLong;
    const isLongTrigger = (lastCandle.close >= baseHigh) || 
                          (prevCandle.close >= baseHigh && currentPrice >= baseHigh * 0.998);

    if (isBullishMomentum && isLongTrigger) {
      // مقاومت پیش‌رو در تایم ۱۵ دقیقه
      const targetResistance = high15m > currentPrice * 1.008 ? high15m : currentPrice + (atr5m * 3.0);
      
      // استاپ ساختاری: زیر کف بیس ۵ دقیقه (با حداقل فاصله امن ۰.۴٪)
      let structuralStop = Number((baseFloor - (atr5m * 0.25)).toFixed(6));
      if (structuralStop >= currentPrice * 0.996) {
        structuralStop = Number((currentPrice * 0.994).toFixed(6));
      }

      // تارگت فرانت‌ران: خروج ۱۰۰٪ نقد در ۷۵٪ مسیر مقاومت
      const fullMove = targetResistance - currentPrice;
      const singleTp = Number((currentPrice + (fullMove * 0.75)).toFixed(6));

      const risk = currentPrice - structuralStop;
      const reward = singleTp - currentPrice;

      // تضمین ریاضی سلامت معامله
      if (risk > 0 && reward > 0 && (reward / risk) >= 1.15) {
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
          confidence: 90,
          setupType: 'PRACTICAL_SCALP_LONG',
          holdingTimeExpected: '۳۰ تا ۹۰ دقیقه',
          createdAt: nowIso,
          timePersian: nowPersian,
          whaleTrap: `تثبیت بالای بیس فشرده ۵ دقیقه با هدف فرانت‌ران قبل از مقاومت ${targetResistance}`,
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

    // =========================================================================
    // ستاپ فروش (SHORT): ضعف در ساختار + شکست یا نفوذ به زیر کف بیس ۵ دقیقه
    // =========================================================================
    const isBearishMomentum = currentPrice <= mid15m && btcRegime.safeForShort;
    const isShortTrigger = (lastCandle.close <= baseLow) || 
                           (prevCandle.close <= baseLow && currentPrice <= baseLow * 1.002);

    if (!signal && isBearishMomentum && isShortTrigger) {
      // حمایت پیش‌رو در تایم ۱۵ دقیقه
      const targetSupport = low15m < currentPrice * 0.992 ? low15m : currentPrice - (atr5m * 3.0);

      // استاپ ساختاری: بالای سقف بیس ۵ دقیقه (با حداقل فاصله امن ۰.۴٪)
      let structuralStop = Number((baseCeiling + (atr5m * 0.25)).toFixed(6));
      if (structuralStop <= currentPrice * 1.004) {
        structuralStop = Number((currentPrice * 1.006).toFixed(6));
      }

      // تارگت فرانت‌ران: خروج ۱۰۰٪ نقد در ۷۵٪ مسیر حمایت
      const fullMove = currentPrice - targetSupport;
      const singleTp = Number((currentPrice - (fullMove * 0.75)).toFixed(6));

      const risk = structuralStop - currentPrice;
      const reward = currentPrice - singleTp;

      // تضمین ریاضی سلامت معامله
      if (risk > 0 && reward > 0 && (reward / risk) >= 1.15) {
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
          confidence: 90,
          setupType: 'PRACTICAL_SCALP_SHORT',
          holdingTimeExpected: '۳۰ تا ۹۰ دقیقه',
          createdAt: nowIso,
          timePersian: nowPersian,
          whaleTrap: `ریزش از بیس فشرده ۵ دقیقه با هدف فرانت‌ران قبل از حمایت ${targetSupport}`,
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

    return signal;
  } catch (err) {
    return null;
  }
}

/**
 * ۳. اسکن بازار
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Fetching active liquid tickers from Gate.io...');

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
    .filter(t => t.symbol && t.symbol.endsWith('_USDT') && t.symbol !== BTC_SYMBOL && t.volumeUsd > 800000)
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
        console.log(`>>> [Scalp Signal Found] ${res.symbol} (${res.direction}) Entry: ${res.entryPrice} | TP: ${res.singleTp} | SL: ${res.structuralStop}`);
      }
    }

    await sleep(40);
  }

  // اولویت‌بندی بر اساس R:R
  signals.sort((a, b) => b.rrRatio - a.rrRatio);
  const bestSignals = signals.slice(0, 2); // انتخاب ۲ ستاپ برتر

  console.log(`>>> Scan finished in ${Date.now() - startTime}ms. Setups found: ${bestSignals.length}`);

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
