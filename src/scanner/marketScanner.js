/**
 * src/scanner/marketScanner.js
 * 
 * 🎯 گام اول: موتور اسکنر اسکالپ تک‌تارگت (Scalp Sniper Engine)
 * - نقشه راه: ساختار ۱۵ دقیقه (شناسایی شکنجه‌ها و مقاومت‌های نقدینگی)
 * - میکروسکوپ و ماشه: تایم‌فریم ۵ دقیقه (جرقه ورود و استاپ ساختاری تنگ)
 * - خروج هوشمند: تک‌تارگت روی ۷۵٪ مسیر (خروج قبل از کلک‌های مقاومت)
 */

import { fetchCandles, fetchTickers } from '../services/gate.js';

const BTC_SYMBOL = 'BTC_USDT';

/**
 * محاسبه میانگین دامنه نوسان واقعی (ATR) برای اعتبارسنجی فاصله استاپ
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
 * یافتن پیوت‌های ماژور (سقف‌ها و کف‌های ساختار)
 */
function findPivots(candles, wing = 2) {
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

    if (isHigh) highs.push({ index: i, price: cHigh, time: candles[i].time });
    if (isLow) lows.push({ index: i, price: cLow, time: candles[i].time });
  }

  return { highs, lows };
}

/**
 * ۱. ارزیابی رژیم و نبض ۵ دقیقه‌ای بیت‌کوین (BTC Scalp Shield)
 */
export async function getBtcRegime() {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(BTC_SYMBOL, '15m', 60),
      fetchCandles(BTC_SYMBOL, '5m', 40)
    ]);

    if (!c15m.length || !c5m.length) {
      throw new Error('BTC candle data unavailable');
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const prev5m = c5m[c5m.length - 2];

    // بررسی مومنتوم فوق‌سریع ۵ دقیقه
    const body5m = Math.abs(last5m.close - last5m.open);
    const avgBody5m = c5m.slice(-15, -1).reduce((s, c) => s + Math.abs(c.close - c.open), 0) / 14;
    const isViolent5mDrop = (last5m.close < last5m.open) && (body5m > avgBody5m * 1.8);
    const isViolent5mPump = (last5m.close > last5m.open) && (body5m > avgBody5m * 1.8);

    // محاسبه تغییرات ۶ ساعته
    let change6h = 0;
    if (c15m.length >= 25) {
      const pStart = c15m[c15m.length - 25].close;
      change6h = Number((((currentPrice - pStart) / pStart) * 100).toFixed(2));
    }

    // مجوز اسکالپ: اگر در ۵ دقیقه اخیر دامپ خشن نداریم، لانگ مجاز است
    const safeForLong = !isViolent5mDrop;
    const safeForShort = !isViolent5mPump;

    // روند کلی ساختار
    let trend = 'RANGE';
    if (change6h > 1.0 && !isViolent5mDrop) trend = 'BULLISH';
    else if (change6h < -1.0 && !isViolent5mPump) trend = 'BEARISH';

    return {
      symbol: BTC_SYMBOL,
      price: currentPrice,
      trend,
      change6h,
      safeForLong,
      safeForShort,
      isViolent5mDrop,
      isViolent5mPump,
      rawCandles: { c15m, c5m }
    };
  } catch (err) {
    console.warn('BTC Regime fallback triggered:', err.message);
    return {
      symbol: BTC_SYMBOL,
      price: 0,
      trend: 'RANGE',
      change6h: 0,
      safeForLong: true,
      safeForShort: true,
      isViolent5mDrop: false,
      isViolent5mPump: false,
      rawCandles: { c15m: [], c5m: [] }
    };
  }
}

/**
 * ۲. غربالگری یک نماد برای شکار موقعیت تک‌تارگت (Single TP)
 */
async function evaluateScalpSymbol(symbol, btcRegime) {
  try {
    const [c15m, c5m] = await Promise.all([
      fetchCandles(symbol, '15m', 60),
      fetchCandles(symbol, '5m', 50)
    ]);

    if (!c15m || c15m.length < 35 || !c5m || c5m.length < 30) {
      return null;
    }

    const currentPrice = c5m[c5m.length - 1].close;
    const last5m = c5m[c5m.length - 1];
    const prev5m = c5m[c5m.length - 2];
    const atr5m = calculateAtr(c5m, 14);

    const pivots15m = findPivots(c15m.slice(0, -1), 2);
    const pivots5m = findPivots(c5m.slice(0, -1), 2);

    let signal = null;

    // =========================================================================
    // ستاپ اسکالپ لانگ (شکنجه کف در ۱۵ دقیقه + جرقه در ۵ دقیقه)
    // =========================================================================
    if (btcRegime.safeForLong && pivots15m.lows.length >= 1) {
      // ۱. یافتن کف ماژور ۱۵ دقیقه که محل تجمع استاپ‌ها بوده است
      const recent15mLows = pivots15m.lows.slice(-3);
      const keyLow15m = recent15mLows.reduce((min, p) => p.price < min.price ? p : min, recent15mLows[0]);

      // آیا شکنجه رخ داده؟ (قیمت کف را در ۱۰ کندل اخیر لمس/شدوی کرده و بازپس گرفته است)
      const last10Candles15m = c15m.slice(-10);
      const lowestIn10 = Math.min(...last10Candles15m.map(c => c.low));
      const hasSweptFloor = lowestIn10 <= keyLow15m.price * 1.002;
      const isAboveFloor = currentPrice >= keyLow15m.price;

      // ۲. یافتن هدف اصلی نقدینگی (نزدیک‌ترین مقاومت ۱۵ دقیقه بالای سر)
      const validHighs15m = pivots15m.highs.filter(h => h.price > currentPrice * 1.006);
      
      if (hasSweptFloor && isAboveFloor && validHighs15m.length >= 1) {
        const nextResistance15m = validHighs15m[0].price;
        const totalDistancePct = ((nextResistance15m - currentPrice) / currentPrice) * 100;

        // فاصله تا مقاومت باید بین ۱.۰٪ تا ۴.۵٪ باشد (محدوده ایده‌آل اسکالپ)
        if (totalDistancePct >= 1.0 && totalDistancePct <= 4.5) {
          
          // ۳. ماشه ۵ دقیقه‌ای: آیا فشردگی شکسته شده و جرقه صعودی خورده؟
          const last4Candles5m = c5m.slice(-5, -1);
          const maxHighInBase5m = Math.max(...last4Candles5m.map(c => Math.max(c.open, c.close)));
          const minLowInBase5m = Math.min(...last4Candles5m.map(c => c.low));

          // جرقه: کندل ۵ دقیقه با بدنه خوب سقف بیس ۵ دقیقه‌ای را شکسته است
          const isSparkUp = (last5m.close > maxHighInBase5m) && (last5m.close > last5m.open);

          if (isSparkUp) {
            // ۴. استاپ ساختاری بی‌رحمانه: زیر کف بیس ۵ دقیقه‌ای (شکست این یعنی اشتباه کردیم و خروج)
            const structuralStop = Number((minLowInBase5m - (atr5m * 0.25)).toFixed(6));
            const stopDistancePct = Number((((currentPrice - structuralStop) / currentPrice) * 100).toFixed(2));

            // استاپ باید تنگ و حرفه‌ای باشد (بین ۰.۳۵٪ تا ۰.۸۵٪ برای لوریج ۱۰ تا ۲۰)
            if (stopDistancePct >= 0.35 && stopDistancePct <= 0.85) {
              
              // ۵. تک‌تارگت هوشمند: روی ۷۵٪ مسیر (خروج کامل قبل از مقاومت و کلک‌های سقف)
              const frontRunDistance = (nextResistance15m - currentPrice) * 0.75;
              const singleTp = Number((currentPrice + frontRunDistance).toFixed(6));
              const targetGainPct = Number((((singleTp - currentPrice) / currentPrice) * 100).toFixed(2));

              const rr = Number((targetGainPct / stopDistancePct).toFixed(2));

              // نسبت سود به زیان حداقل ۱.۵ به ۱
              if (rr >= 1.5 && targetGainPct >= 0.75) {
                const nowTimeStr = new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });

                signal = {
                  symbol,
                  direction: 'LONG',
                  entryPrice: currentPrice,
                  stopLoss: structuralStop,
                  tp1: singleTp, // تک‌تارگت (TP1 تنها هدف ماست)
                  tp2: null,
                  tp3: null,
                  singleTp: true,
                  targetGainPct,
                  stopDistancePct,
                  riskRewardRatio: rr,
                  confidence: 90,
                  setupType: 'SCALP_SHAKEOUT_SPARK',
                  whaleTrap: `شکنجه کف ${keyLow15m.price} پایان یافت؛ جرقه ۵ دقیقه‌ای صادر شد`,
                  resistancePrice: nextResistance15m,
                  evidence: [
                    `کف حمایتی ۱۵ دقیقه پاکسازی شد و استاپ‌های خرد جمع‌آوری گردید`,
                    `خروج روی ۷۵٪ مسیر قبل از مقاومت ${nextResistance15m} جهت فرار از کلک سقف`,
                    `استاپ ساختاری بسیار تنگ در فاصله ${stopDistancePct}% (مناسب لوریج ۱۰ تا ۲۰)`
                  ],
                  timeline: [
                    {
                      timestamp: Date.now(),
                      timeFa: nowTimeStr,
                      event: 'SIGNAL_ISSUED',
                      text: `🎯 سیگنال اسکالپ صادر شد | ورود: ${currentPrice} | تک‌تارگت: ${singleTp} (+${targetGainPct}%) | استاپ: ${structuralStop}`
                    }
                  ],
                  timestamp: Date.now()
                };
              }
            }
          }
        }
      }
    }

    // =========================================================================
    // ستاپ اسکالپ شورت (شکنجه سقف در ۱۵ دقیقه + جرقه ریزش در ۵ دقیقه)
    // =========================================================================
    if (!signal && btcRegime.safeForShort && pivots15m.highs.length >= 1) {
      const recent15mHighs = pivots15m.highs.slice(-3);
      const keyHigh15m = recent15mHighs.reduce((max, p) => p.price > max.price ? p : max, recent15mHighs[0]);

      const last10Candles15m = c15m.slice(-10);
      const highestIn10 = Math.max(...last10Candles15m.map(c => c.high));
      const hasSweptCeiling = highestIn10 >= keyHigh15m.price * 0.998;
      const isBelowCeiling = currentPrice <= keyHigh15m.price;

      const validLows15m = pivots15m.lows.filter(l => l.price < currentPrice * 0.994);

      if (hasSweptCeiling && isBelowCeiling && validLows15m.length >= 1) {
        const nextSupport15m = validLows15m[0].price;
        const totalDistancePct = ((currentPrice - nextSupport15m) / currentPrice) * 100;

        if (totalDistancePct >= 1.0 && totalDistancePct <= 4.5) {
          const last4Candles5m = c5m.slice(-5, -1);
          const minLowInBase5m = Math.min(...last4Candles5m.map(c => Math.min(c.open, c.close)));
          const maxHighInBase5m = Math.max(...last4Candles5m.map(c => c.high));

          const isSparkDown = (last5m.close < minLowInBase5m) && (last5m.close < last5m.open);

          if (isSparkDown) {
            const structuralStop = Number((maxHighInBase5m + (atr5m * 0.25)).toFixed(6));
            const stopDistancePct = Number((((structuralStop - currentPrice) / currentPrice) * 100).toFixed(2));

            if (stopDistancePct >= 0.35 && stopDistancePct <= 0.85) {
              const frontRunDistance = (currentPrice - nextSupport15m) * 0.75;
              const singleTp = Number((currentPrice - frontRunDistance).toFixed(6));
              const targetGainPct = Number((((currentPrice - singleTp) / currentPrice) * 100).toFixed(2));

              const rr = Number((targetGainPct / stopDistancePct).toFixed(2));

              if (rr >= 1.5 && targetGainPct >= 0.75) {
                const nowTimeStr = new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });

                signal = {
                  symbol,
                  direction: 'SHORT',
                  entryPrice: currentPrice,
                  stopLoss: structuralStop,
                  tp1: singleTp,
                  tp2: null,
                  tp3: null,
                  singleTp: true,
                  targetGainPct,
                  stopDistancePct,
                  riskRewardRatio: rr,
                  confidence: 90,
                  setupType: 'SCALP_CEILING_TRAP',
                  whaleTrap: `تله سقف ${keyHigh15m.price} زده شد؛ جرقه ۵ دقیقه‌ای ریزش فعال گردید`,
                  supportPrice: nextSupport15m,
                  evidence: [
                    `نقدینگی بالای سقف ۱۵ دقیقه برداشته شد و خریداران خرد به دام افتادند`,
                    `خروج روی ۷۵٪ مسیر قبل از حمایت ${nextSupport15m} جهت تسویه مطمئن`,
                    `استاپ ساختاری بسیار تنگ در فاصله ${stopDistancePct}% (مناسب لوریج ۱۰ تا ۲۰)`
                  ],
                  timeline: [
                    {
                      timestamp: Date.now(),
                      timeFa: nowTimeStr,
                      event: 'SIGNAL_ISSUED',
                      text: `🎯 سیگنال اسکالپ صادر شد | ورود: ${currentPrice} | تک‌تارگت: ${singleTp} (+${targetGainPct}%) | استاپ: ${structuralStop}`
                    }
                  ],
                  timestamp: Date.now()
                };
              }
            }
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
 * ۳. اسکن بازار فیوچرز Gate.io برای کشف فرصت‌های تک‌تارگت
 */
export async function scanMarket(btcRegime) {
  const startTime = Date.now();
  console.log('Fetching liquid tickers from Gate.io for Scalp Sniper...');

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
    .filter(t => t.volumeUsd >= 1500000) // حداقل ۱.۵ میلیون دلار حجم برای فرار از اسلیپیج
    .sort((a, b) => b.volumeUsd - a.volumeUsd)
    .slice(0, 45);

  console.log(`Analyzing ${filteredTickers.length} candidate pairs on 15m/5m frames...`);

  const signals = [];
  const batchSize = 5;

  for (let i = 0; i < filteredTickers.length; i += batchSize) {
    const batch = filteredTickers.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(item => evaluateScalpSymbol(item.symbol, btcRegime))
    );

    for (const res of results) {
      if (res) signals.push(res);
    }
  }

  // اولویت‌بندی بر اساس بهترین نسبت سود به ریسک (R:R)
  signals.sort((a, b) => b.riskRewardRatio - a.riskRewardRatio);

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
    scannedCount: filteredTickers.length,
    signalsCount: signals.length,
    signals,
    topOpportunities: signals.slice(0, 3)
  };
}
