import { fetchCandles } from '../services/gate.js';

// ============================================================
// 🎖️ فرمانده بیت‌کوین (BTC Command Center)
// فاز بازار، جهت سوخت، کلک اخیر، Displacement و نقشه نقدینگی
// ============================================================

const PHASE_FA = {
  LAUNCH: 'پرتاب (پس از پاکسازی کامل استاپ‌ها)',
  ACCUMULATION: 'انباشت (پاکسازی‌های مکرر کف)',
  EXPANSION_UP: 'روند صعودی در جریان',
  DISTRIBUTION: 'توزیع (پس از تله گاوی)',
  MARKDOWN: 'روند نزولی در جریان',
  RANGE_UNCLEAR: 'رنج مبهم (بدون سوخت مشخص)'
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
  return 100 - 100 / (1 + rs);
}

// یافتن پیوت‌های تاییدشده سقف (wing کندل تایید در هر طرف)
function findSwingHighs(candles, lookback, wing = 2) {
  const result = [];
  const start = Math.max(wing, candles.length - lookback);
  for (let i = start; i < candles.length - wing; i++) {
    const h = candles[i].high;
    let isPivot = true;
    for (let j = i - wing; j <= i + wing; j++) {
      if (j !== i && candles[j].high >= h) { isPivot = false; break; }
    }
    if (isPivot) result.push({ index: i, time: candles[i].time, price: h });
  }
  return result;
}

// یافتن پیوت‌های تاییدشده کف
function findSwingLows(candles, lookback, wing = 2) {
  const result = [];
  const start = Math.max(wing, candles.length - lookback);
  for (let i = start; i < candles.length - wing; i++) {
    const l = candles[i].low;
    let isPivot = true;
    for (let j = i - wing; j <= i + wing; j++) {
      if (j !== i && candles[j].low <= l) { isPivot = false; break; }
    }
    if (isPivot) result.push({ index: i, time: candles[i].time, price: l });
  }
  return result;
}

// خوشه‌بندی سطوح نزدیک به هم (Equal Highs/Lows) = استخرهای نقدینگی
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

// نقشه نقدینگی: مهم‌ترین استخر لمس‌نشده بالا و پایین قیمت فعلی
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
      // استخر با لمس‌های بیشتر (سقف/کف‌های برابر) مهم‌تر است؛ فاصله دورتر امتیاز کم می‌گیرد
      const score = p.touches * 3 - distancePercent * 0.5;
      if (score > bestScore) { bestScore = score; best = p; }
    }
    const distancePercent = Number((Math.abs(best.price - currentPrice) / currentPrice * 100).toFixed(2));
    return { price: Number(best.price.toFixed(6)), distancePercent, touches: best.touches, side: best.side };
  };

  return { up: pickBest(upPools), down: pickBest(downPools) };
}

// تشخیص کلک (سوئیپ): نفوذ به پیوت قبلی و بازپس‌گیری با بسته‌شدن کندل
function detectSweep(candles, swingHighs, swingLows, barsBack = 6) {
  const n = candles.length;
  for (let k = 1; k <= barsBack; k++) {
    const i = n - k;
    if (i <= 0) break;
    const c = candles[i];

    const priorLows = swingLows.filter(s => s.index < i - 1).slice(-6);
    for (const s of priorLows) {
      if (c.low < s.price && c.close > s.price) {
        return { side: 'DOWN', barsAgo: k, level: Number(s.price.toFixed(6)), sideFa: 'کف (جمع استاپ خریداران)' };
      }
    }
    const priorHighs = swingHighs.filter(s => s.index < i - 1).slice(-6);
    for (const s of priorHighs) {
      if (c.high > s.price && c.close < s.price) {
        return { side: 'UP', barsAgo: k, level: Number(s.price.toFixed(6)), sideFa: 'سقف (تله گاوی)' };
      }
    }
  }
  return null;
}

// تشخیص Displacement: کندل جهشی با بدنه و حجم بزرگ که ساختار خرد را می‌شکند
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

// روند ساختاری از دو پیوت آخر ۴ ساعته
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

function buildNeutral(regime, messageFa) {
  return {
    generatedAt: Date.now(),
    directive: {
      phase: 'RANGE_UNCLEAR',
      phaseFa: PHASE_FA.RANGE_UNCLEAR,
      fuelDirection: 'NEUTRAL',
      fuelFa: 'خنثی',
      bias: 'NEUTRAL',
      confidence: 35
    },
    liquidity: { up: null, down: null },
    sweep: null,
    displacement: null,
    structureTrend: 'RANGE',
    structTrendFa: 'رنج',
    changes: { h6: regime.change6h, h24: 0 },
    rsi: { m15: regime.btc15mRsi, h1: regime.btc1hRsi },
    orderFa: 'ورود تهاجمی توصیه نمی‌شود؛ فقط ستاپ‌های با اختلاف شدید از BTC بررسی می‌شوند.',
    summaryFa: messageFa,
    regime,
    btc1hCloses: []
  };
}

export async function analyzeBtcCommander() {
  const neutralRegime = { trend: 'RANGE', safeForLong: true, safeForShort: true, btc1hRsi: 50, btc15mRsi: 50, change6h: 0 };
  try {
    const [c4h, c1h, c15m, c5m] = await Promise.all([
      fetchCandles('BTC_USDT', '4h', 60),
      fetchCandles('BTC_USDT', '1h', 96),
      fetchCandles('BTC_USDT', '15m', 64),
      fetchCandles('BTC_USDT', '5m', 48)
    ]);

    if (!c1h.length || !c4h.length || !c15m.length) {
      return buildNeutral(neutralRegime, 'داده‌های کافی دریافت نشد؛ فرمانده در حالت انتظار است.');
    }

    const currentPrice = c15m[c15m.length - 1].close;

    // پیوت‌ها و روند ساختاری
    const swings4hH = findSwingHighs(c4h, 60, 2);
    const swings4hL = findSwingLows(c4h, 60, 2);
    const swings1hH = findSwingHighs(c1h, 96, 2);
    const swings1hL = findSwingLows(c1h, 96, 2);
    const structTrend = structureTrendFromSwings(swings4hH, swings4hL);

    // نقدینگی‌های بزرگ لمس‌نشده (مقصد نهنگ)
    const liquidity = buildLiquidityPools(c1h, swings1hH, swings1hL, currentPrice);

    // کلک‌ها و Displacement
    const sweep1h = detectSweep(c1h, swings1hH, swings1hL, 6);
    const sweep15m = detectSweep(
      c15m,
      findSwingHighs(c15m, 64, 2),
      findSwingLows(c15m, 64, 2),
      6
    );
    const sweep = sweep1h || sweep15m;
    const displacement = detectDisplacement(c15m, 4) || detectDisplacement(c5m, 3);

    // تغییرات قیمت
    const price6hAgo = c1h[Math.max(0, c1h.length - 7)].close;
    const price24hAgo = c1h[Math.max(0, c1h.length - 25)].close;
    const change6h = ((currentPrice - price6hAgo) / price6hAgo) * 100;
    const change24h = ((currentPrice - price24hAgo) / price24hAgo) * 100;

    const rsi15m = calculateRsi(c15m, 14);
    const rsi1h = calculateRsi(c1h, 14);

    // کف‌های بالاتر بعد از سوئیپ کف = انباشت قوی‌تر؛ سقف‌های پایین‌تر بعد از تله گاوی = توزیع قوی‌تر
    const higherLows = swings1hL.length >= 2 &&
      swings1hL[swings1hL.length - 1].price > swings1hL[swings1hL.length - 2].price;
    const lowerHighs = swings1hH.length >= 2 &&
      swings1hH[swings1hH.length - 1].price < swings1hH[swings1hH.length - 2].price;

    // ---------- تعیین فاز و جهت سوخت ----------
    let phase = 'RANGE_UNCLEAR';
    let fuelDirection = 'NEUTRAL';
    let bias = 'NEUTRAL';
    let confidence = 35;

    if (sweep && sweep.side === 'DOWN' && displacement && displacement.side === 'UP') {
      // کلک کف زده شد و با کندل جهشی صعودی بازپس‌گیری شد => پرتاب
      phase = 'LAUNCH';
      fuelDirection = 'UP';
      bias = 'LONG';
      confidence = 75 + Math.min(15, (displacement.volumeX - 1.5) * 10);
    } else if (sweep && sweep.side === 'UP' && displacement && displacement.side === 'DOWN') {
      // تله گاوی سقف و پرتاب نزولی => توزیع
      phase = 'DISTRIBUTION';
      fuelDirection = 'DOWN';
      bias = 'SHORT';
      confidence = 75 + Math.min(15, (displacement.volumeX - 1.5) * 10);
    } else if (sweep && sweep.side === 'DOWN') {
      // سوئیپ کف بدون Displacement => احتمال انباشت در جریان
      phase = 'ACCUMULATION';
      fuelDirection = 'UP';
      bias = 'LONG';
      confidence = higherLows ? 65 : 55;
    } else if (sweep && sweep.side === 'UP') {
      // سوئیپ سقف بدون Displacement => احتمال توزیع در جریان
      phase = 'DISTRIBUTION';
      fuelDirection = 'DOWN';
      bias = 'SHORT';
      confidence = lowerHighs ? 65 : 55;
    } else if (structTrend === 'UP' && displacement && displacement.side === 'UP') {
      phase = 'EXPANSION_UP';
      fuelDirection = 'UP';
      bias = 'LONG';
      confidence = 65;
    } else if (structTrend === 'DOWN' && displacement && displacement.side === 'DOWN') {
      phase = 'MARKDOWN';
      fuelDirection = 'DOWN';
      bias = 'SHORT';
      confidence = 65;
    } else if (structTrend === 'UP' && change6h > 1.2) {
      phase = 'EXPANSION_UP';
      fuelDirection = 'UP';
      bias = 'LONG';
      confidence = 55;
    } else if (structTrend === 'DOWN' && change6h < -1.2) {
      phase = 'MARKDOWN';
      fuelDirection = 'DOWN';
      bias = 'SHORT';
      confidence = 55;
    }

    confidence = Math.round(Math.min(92, confidence));
    const fuelFa = fuelDirection === 'UP' ? 'صعودی' : (fuelDirection === 'DOWN' ? 'نزولی' : 'خنثی');

    // سپرهای امنیتی (سازگار با موتور قبلی)
    const severeDump = rsi15m < 30 || change6h < -3;
    const severePump = rsi15m > 75 || change6h > 4;
    const strongFuel = confidence >= 70;
    const safeForLong = !severeDump && !(fuelDirection === 'DOWN' && strongFuel);
    const safeForShort = !severePump && !(fuelDirection === 'UP' && strongFuel);

    let trend = 'RANGE';
    if (fuelDirection === 'UP' && confidence >= 55) trend = 'BULLISH';
    else if (fuelDirection === 'DOWN' && confidence >= 55) trend = 'BEARISH';

    // ---------- متن فارسی ----------
    const orderFa = bias === 'LONG'
      ? 'لانگ‌ها اولویت دارند؛ شورت فقط برای ارزهایی که به‌شدت ضعیف‌تر از BTC هستند.'
      : bias === 'SHORT'
        ? 'شورت‌ها اولویت دارند؛ لانگ فقط برای ارزهایی که به‌شدت قوی‌تر از BTC هستند.'
        : 'ورود تهاجمی توصیه نمی‌شود؛ فقط ستاپ‌های با اختلاف شدید از BTC بررسی می‌شوند.';

    const sweepFa = sweep
      ? `سوئیپ ${sweep.sideFa} در ${sweep.barsAgo} کندل اخیر (سطح ${sweep.level})`
      : 'کلک جدیدی در ۶ کندل اخیر ثبت نشده';
    const dispFa = displacement
      ? `کندل جهشی ${displacement.sideFa} با حجم ${displacement.volumeX}x در ${displacement.barsAgo} کندل اخیر`
      : 'Displacement ثبت نشده';

    const summaryFa = `فاز: ${PHASE_FA[phase]} | سوخت ${fuelFa} با اطمینان ${confidence}% | ${sweepFa} | ${dispFa}. دستور اجرایی: ${orderFa}`;

    return {
      generatedAt: Date.now(),
      directive: {
        phase,
        phaseFa: PHASE_FA[phase],
        fuelDirection,
        fuelFa,
        bias,
        confidence
      },
      liquidity,
      sweep,
      displacement,
      structureTrend: structTrend,
      structTrendFa: structTrend === 'UP' ? 'صعودی' : (structTrend === 'DOWN' ? 'نزولی' : 'رنج'),
      changes: { h6: Number(change6h.toFixed(2)), h24: Number(change24h.toFixed(2)) },
      rsi: { m15: Number(rsi15m.toFixed(1)), h1: Number(rsi1h.toFixed(1)) },
      orderFa,
      summaryFa,
      regime: {
        trend,
        safeForLong,
        safeForShort,
        btc1hRsi: Number(rsi1h.toFixed(1)),
        btc15mRsi: Number(rsi15m.toFixed(1)),
        change6h: Number(change6h.toFixed(2))
      },
      btc1hCloses: c1h.map(c => c.close)
    };
  } catch (err) {
    return buildNeutral(neutralRegime, `خطای موقت در تحلیل فرمانده: ${err.message}`);
  }
}
