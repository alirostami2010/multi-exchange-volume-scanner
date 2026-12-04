/**
 * src/analysis/btcCommander.js
 * 
 * 🎖️ اتاق فرمان و هوش نقدینگی بیت‌کوین (BTC Institutional Command Center)
 * شامل: تحلیل تایم‌فریم‌های 4h/1h/15m/5m، استخرهای نقدینگی خوشه‌ای،
 * کندل‌های جهشی (Displacement)، تله‌های سوئیپ و صدور فرامین اجرایی فارسی.
 */

import { fetchCandles } from '../services/gate.js';

const BTC_SYMBOL = 'BTC_USDT';

const PHASE_FA = {
  LAUNCH: 'پرتاب و تخلیه پرشتاب سوخت (Displacement)',
  ACCUMULATION: 'انباشت و بلعیدن سفارشات خرد (Accumulation)',
  EXPANSION_UP: 'توسعه روند صعودی نهنگ‌ها',
  DISTRIBUTION: 'توزیع مخفی در سقف‌ها (Distribution)',
  MARKDOWN: 'تخلیه سنگین و ریزش مهندسی‌شده',
  RANGE_UNCLEAR: 'رِنج مبهم (در انتظار فعال‌سازی تله)'
};

function average(values) {
  if (!values || values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function calculateRsi(candles, period = 14) {
  if (!candles || candles.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) {
      avgGain = (avgGain * (period - 1) + diff) / period;
      avgLoss = (avgLoss * (period - 1)) / period;
    } else {
      avgGain = (avgGain * (period - 1)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.abs(diff)) / period;
    }
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

// پیوت‌های ماژور با بال‌های تاییدیه
function findSwingHighs(candles, lookback = 60, wing = 2) {
  const result = [];
  const start = Math.max(wing, candles.length - lookback);
  for (let i = start; i < candles.length - wing; i++) {
    const h = candles[i].high;
    let isPivot = true;
    for (let j = i - wing; j <= i + wing; j++) {
      if (j !== i && candles[j].high >= h) {
        isPivot = false;
        break;
      }
    }
    if (isPivot) result.push({ index: i, time: candles[i].time, price: h });
  }
  return result;
}

function findSwingLows(candles, lookback = 60, wing = 2) {
  const result = [];
  const start = Math.max(wing, candles.length - lookback);
  for (let i = start; i < candles.length - wing; i++) {
    const l = candles[i].low;
    let isPivot = true;
    for (let j = i - wing; j <= i + wing; j++) {
      if (j !== i && candles[j].low <= l) {
        isPivot = false;
        break;
      }
    }
    if (isPivot) result.push({ index: i, time: candles[i].time, price: l });
  }
  return result;
}

// خوشه‌بندی سقف‌ها و کف‌های برابر جهت کشف استخرهای نقدینگی نهنگ
function clusterLevels(levels, tolPct = 0.25) {
  const clusters = [];
  for (const lv of levels) {
    let merged = false;
    for (const c of clusters) {
      if (Math.abs(c.price - lv.price) / c.price * 100 <= tolPct) {
        c.price = (c.price * c.touches + lv.price) / (c.touches + 1);
        c.touches += 1;
        c.lastTime = Math.max(c.lastTime, lv.time);
        merged = true;
        break;
      }
    }
    if (!merged) clusters.push({ price: lv.price, touches: 1, lastTime: lv.time });
  }
  return clusters;
}

function buildLiquidityPools(candles, swingHighs, swingLows, currentPrice) {
  const highClusters = clusterLevels(swingHighs.map(s => ({ price: s.price, time: s.time })));
  const lowClusters = clusterLevels(swingLows.map(s => ({ price: s.price, time: s.time })));
  const periodHigh = Math.max(...candles.map(c => c.high));
  const periodLow = Math.min(...candles.map(c => c.low));

  const upPools = [
    ...highClusters.map(c => ({ price: c.price, touches: c.touches, lastTime: c.lastTime, side: 'UP' })),
    { price: periodHigh, touches: 1, lastTime: 0, side: 'UP' }
  ].filter(p => p.price > currentPrice);

  const downPools = [
    ...lowClusters.map(c => ({ price: c.price, touches: c.touches, lastTime: c.lastTime, side: 'DOWN' })),
    { price: periodLow, touches: 1, lastTime: 0, side: 'DOWN' }
  ].filter(p => p.price < currentPrice);

  const pickBest = (pools) => {
    if (!pools.length) return null;
    let best = null;
    let bestScore = -Infinity;
    for (const p of pools) {
      const distancePercent = Math.abs(p.price - currentPrice) / currentPrice * 100;
      const score = (p.touches * 3) - (distancePercent * 0.5);
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    const distancePercent = Number((Math.abs(best.price - currentPrice) / currentPrice * 100).toFixed(2));
    return { price: Number(best.price.toFixed(2)), distancePercent, touches: best.touches, side: best.side };
  };

  return { up: pickBest(upPools), down: pickBest(downPools) };
}

// تشخیص سوئیپ و هانت استاپ‌لاس‌ها
function detectSweep(candles, swingHighs, swingLows, barsBack = 6) {
  const n = candles.length;
  for (let k = 1; k <= barsBack; k++) {
    const i = n - k;
    if (i <= 0) break;
    const c = candles[i];
    const priorLows = swingLows.filter(s => s.index < i - 1).slice(-6);
    for (const s of priorLows) {
      if (c.low < s.price && c.close > s.price) {
        return { side: 'DOWN', barsAgo: k, level: Number(s.price.toFixed(2)), sideFa: 'کف (جمع استاپ خریداران)' };
      }
    }
    const priorHighs = swingHighs.filter(s => s.index < i - 1).slice(-6);
    for (const s of priorHighs) {
      if (c.high > s.price && c.close < s.price) {
        return { side: 'UP', barsAgo: k, level: Number(s.price.toFixed(2)), sideFa: 'سقف (تله گاوی)' };
      }
    }
  }
  return null;
}

// تشخیص کندل جابجایی سنگین نقدینگی (Displacement)
function detectDisplacement(candles, barsBack = 4) {
  const n = candles.length;
  if (n < 20) return null;
  const bodies = candles.slice(-30, -1).map(c => Math.abs(c.close - c.open));
  const vols = candles.slice(-30, -1).map(c => c.volume);
  const avgBody = average(bodies);
  const avgVol = average(vols);
  if (avgBody <= 0 || avgVol <= 0) return null;

  for (let k = 1; k <= barsBack; k++) {
    const i = n - k;
    if (i <= 6) break;
    const c = candles[i];
    const body = Math.abs(c.close - c.open);
    const volumeX = c.volume / avgVol;
    if (body > avgBody * 1.6 && volumeX >= 1.5) {
      const side = c.close > c.open ? 'UP' : 'DOWN';
      const window = candles.slice(i - 6, i);
      const hi = Math.max(...window.map(x => x.high));
      const lo = Math.min(...window.map(x => x.low));
      if (side === 'UP' && c.close > hi) return { side, barsAgo: k, volumeX: Number(volumeX.toFixed(2)), sideFa: 'صعودی' };
      if (side === 'DOWN' && c.close < lo) return { side, barsAgo: k, volumeX: Number(volumeX.toFixed(2)), sideFa: 'نزولی' };
    }
  }
  return null;
}

function structureTrendFromSwings(highs, lows) {
  if (highs.length < 2 || lows.length < 2) return 'RANGE';
  const hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
  const hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
  const lh = !hh;
  const ll = !hl;
  if (hh && hl) return 'UP';
  if (lh && ll) return 'DOWN';
  return 'RANGE';
}

/**
 * تابع مرکزی تحلیل فرمانده بیت‌کوین
 * منعطف: اگر کندل‌ها ارسال نشوند، خودش مستقیماً با 4H دریافت می‌کند.
 */
export async function analyzeBtcCommander(preFetched1h = null, preFetched15m = null, preFetched5m = null) {
  let c4h, c1h, c15m, c5m;

  if (preFetched1h && preFetched15m) {
    c1h = preFetched1h;
    c15m = preFetched15m;
    c5m = preFetched5m || [];
    try {
      c4h = await fetchCandles(BTC_SYMBOL, '4h', 60);
    } catch (e) {
      c4h = [];
    }
  } else {
    const fetched = await Promise.all([
      fetchCandles(BTC_SYMBOL, '4h', 60),
      fetchCandles(BTC_SYMBOL, '1h', 96),
      fetchCandles(BTC_SYMBOL, '15m', 64),
      fetchCandles(BTC_SYMBOL, '5m', 48)
    ]);
    c4h = fetched[0];
    c1h = fetched[1];
    c15m = fetched[2];
    c5m = fetched[3];
  }

  if (!c1h.length || !c15m.length) {
    return {
      phase: 'RANGE',
      fuelDirection: 'NEUTRAL',
      bias: 'NEUTRAL',
      confidence: 35,
      activeTrap: { detected: false, trapName: 'NO_TRAP' },
      restingLiquidity: { up: null, down: null },
      summaryFa: 'داده کافی دریافت نشد.'
    };
  }

  const currentPrice = c15m[c15m.length - 1].close;

  // پیوت‌های تایم‌فریم‌های مختلف
  const swings4hH = c4h.length ? findSwingHighs(c4h, 60, 2) : [];
  const swings4hL = c4h.length ? findSwingLows(c4h, 60, 2) : [];
  const swings1hH = findSwingHighs(c1h, 96, 2);
  const swings1hL = findSwingLows(c1h, 96, 2);
  const swings15mH = findSwingHighs(c15m, 64, 2);
  const swings15mL = findSwingLows(c15m, 64, 2);

  const structTrend = structureTrendFromSwings(swings4hH.length ? swings4hH : swings1hH, swings4hL.length ? swings4hL : swings1hL);
  const liquidity = buildLiquidityPools(c1h, swings1hH, swings1hL, currentPrice);

  const sweep = detectSweep(c1h, swings1hH, swings1hL, 6) || detectSweep(c15m, swings15mH, swings15mL, 6);
  const displacement = (c5m.length ? detectDisplacement(c5m, 3) : null) || detectDisplacement(c15m, 4);

  const price6hAgo = c1h[Math.max(0, c1h.length - 7)].close;
  const change6h = ((currentPrice - price6hAgo) / price6hAgo) * 100;
  const rsi15m = calculateRsi(c15m, 14);
  const rsi1h = calculateRsi(c1h, 14);

  // تعیین فاز حرکت نهنگ
  let phase = 'RANGE_UNCLEAR';
  let fuelDirection = 'NEUTRAL';
  let bias = 'NEUTRAL';
  let confidence = 40;

  if (sweep && sweep.side === 'DOWN' && displacement && displacement.side === 'UP') {
    phase = 'LAUNCH';
    fuelDirection = 'SEEK_UP_LIQUIDITY';
    bias = 'LONG';
    confidence = 88;
  } else if (sweep && sweep.side === 'UP' && displacement && displacement.side === 'DOWN') {
    phase = 'DISTRIBUTION';
    fuelDirection = 'SEEK_DOWN_LIQUIDITY';
    bias = 'SHORT';
    confidence = 88;
  } else if (sweep && sweep.side === 'DOWN') {
    phase = 'ACCUMULATION';
    fuelDirection = 'SEEK_UP_LIQUIDITY';
    bias = 'LONG';
    confidence = 72;
  } else if (sweep && sweep.side === 'UP') {
    phase = 'DISTRIBUTION';
    fuelDirection = 'SEEK_DOWN_LIQUIDITY';
    bias = 'SHORT';
    confidence = 72;
  } else if (structTrend === 'UP' && displacement?.side === 'UP') {
    phase = 'EXPANSION_UP';
    fuelDirection = 'SEEK_UP_LIQUIDITY';
    bias = 'LONG';
    confidence = 68;
  } else if (structTrend === 'DOWN' && displacement?.side === 'DOWN') {
    phase = 'MARKDOWN';
    fuelDirection = 'SEEK_DOWN_LIQUIDITY';
    bias = 'SHORT';
    confidence = 68;
  }

  const fuelFa = fuelDirection === 'SEEK_UP_LIQUIDITY' ? 'صعودی' : (fuelDirection === 'SEEK_DOWN_LIQUIDITY' ? 'نزولی' : 'خنثی');
  const sweepFa = sweep ? `سوئیپ ${sweep.sideFa} سطح ${sweep.level}` : 'سوئیپ جدیدی ثبت نشده';
  const dispFa = displacement ? `کندل جهشی ${displacement.sideFa} با حجم ${displacement.volumeX}x` : 'بدون Displacement';
  const orderFa = bias === 'LONG' ? 'تمرکز کامل روی لانگ در کف‌ها' : (bias === 'SHORT' ? 'تمرکز روی شورت در سقف‌ها' : 'ورود فقط با اختلاف شتاب قوی');
  const summaryFa = `فاز: ${PHASE_FA[phase] || phase} | سوخت: ${fuelFa} | ${sweepFa} | ${dispFa}`;

  // شیوه خروجی تلفیقی: هم متغیرهای شما و هم کلیدهای مورد نیاز index.js را ارائه می‌دهد
  return {
    phase,
    phaseFa: PHASE_FA[phase] || phase,
    fuelDirection,
    fuelFa,
    bias,
    confidence,
    summaryFa,
    orderFa,
    structuralInvalidation: sweep ? sweep.level : (bias === 'LONG' ? liquidity.down?.price : liquidity.up?.price),
    activeTrap: {
      detected: !!sweep,
      trapName: sweep ? (sweep.side === 'DOWN' ? 'BEAR_TRAP_SWEEP' : 'BULL_TRAP_SWEEP') : 'NONE',
      side: sweep?.side,
      level: sweep?.level,
      barsAgo: sweep?.barsAgo
    },
    restingLiquidity: liquidity,
    liquidity,
    sweep,
    displacement,
    structureTrend: structTrend,
    rsi: { m15: Number(rsi15m.toFixed(1)), h1: Number(rsi1h.toFixed(1)) },
    change6h: Number(change6h.toFixed(2))
  };
}
