import {
  requestGate,
  normalizeCandle,
  requireArray,
  number,
  positive,
  round,
  mapPool,
  sleep,
} from '../services/gate.js';

export const STRATEGY_VERSION = 'gate-structural-swing-v1';

export const CONFIG = Object.freeze({
  MODE: 'STRUCTURAL_SWING',
  ENABLE_LONG: true,
  ENABLE_SHORT: true,
  MIN_QUOTE_VOLUME_24H: 1500000,
  SCAN_LIMIT: 0,
  TOP_COUNT: Number.MAX_SAFE_INTEGER,
  CONCURRENCY: 4,
  STRUCTURAL_LOOKBACK_HOURS: 72,
  MIN_PIVOT_SCORE: 60,
  NEAR_LEVEL_ATR: 0.6,
  MAX_ENTRY_DRIFT_ATR: 0.4,
  STOP_BELOW_PIVOT_ATR: 0.2,
  ENTRY_BAND_ATR: 0.05,
  MAX_ENTRY_BAND_PCT: 0.05,
  MAX_STOP_PCT: 5,
  ENTRY_VALID_MINUTES: 10,
  FEE_RATE_PER_SIDE: 0.0006,
  SLIPPAGE_RATE_PER_SIDE: 0.0003,
  MAX_SCAN_AGE_SECONDS: 240,
  MAX_QUOTE_AGE_SECONDS: 60,
});

const HOUR = 3600;
const M15 = 900;
const M5 = 300;

function iso(s) { return new Date(s * 1000).toISOString(); }
function expectedLast(asOf, sec) { return Math.floor(asOf / sec) * sec - sec; }
function mean(v) { return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; }
function median(v) {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function pctChange(a, b) { return positive(a) && positive(b) ? ((b / a) - 1) * 100 : null; }

function cleanCandles(raw, sec, asOf) {
  const rows = requireArray(raw, 'candlesticks');
  const map = new Map();
  for (const r of rows) {
    const t = number(r?.t);
    if (t == null || !Number.isInteger(t) || t % sec !== 0) throw new Error('INVALID_CANDLE_TIME');
    if (t + sec > asOf) continue;
    const c = normalizeCandle(r);
    if (!c) throw new Error('INVALID_CANDLE_DATA');
    const sig = JSON.stringify([c.open, c.high, c.low, c.close, c.volumeContracts, c.quoteTurnover]);
    const old = map.get(t);
    if (old && old.sig !== sig) throw new Error('CONFLICTING_CANDLES');
    if (!old) map.set(t, { candle: c, sig });
  }
  return [...map.values()].map(x => x.candle).sort((a, b) => a.time - b.time);
}

function continuous(candles, count, sec, last) {
  if (candles.length < count) return false;
  const r = candles.slice(-count);
  if (r.at(-1).time !== last) return false;
  for (let i = 1; i < r.length; i++) {
    if (r[i].time - r[i - 1].time !== sec) return false;
  }
  return true;
}

function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  let p = values[0];
  return values.map((v, i) => (p = i === 0 ? v : k * v + (1 - k) * p));
}

function wilder(values, period = 14) {
  const out = new Array(values.length).fill(null);
  let p = null, seed = [];
  values.forEach((v, i) => {
    if (!Number.isFinite(v)) { p = null; seed = []; return; }
    if (p == null) { seed.push(v); if (seed.length === period) { p = mean(seed); out[i] = p; } return; }
    p = (p * (period - 1) + v) / period;
    out[i] = p;
  });
  return out;
}

function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  g /= period; l /= period;
  const calc = () => g === 0 && l === 0 ? 50 : l === 0 ? 100 : 100 - 100 / (1 + g / l);
  out[period] = calc();
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (period - 1) + Math.max(d, 0)) / period;
    l = (l * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = calc();
  }
  return out;
}

export function indicators(candles) {
  if (!candles.length) return [];
  const closes = candles.map(c => c.close);
  const e9 = ema(closes, 9), e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const macd = closes.map((_, i) => e12[i] - e26[i]);
  const macdSig = ema(macd, 9), rsiVals = rsi(closes);
  const tr = [], pm = [], mm = [];
  candles.forEach((c, i) => {
    const p = candles[i - 1];
    tr.push(p ? Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)) : c.high - c.low);
    const up = p ? c.high - p.high : 0, dn = p ? p.low - c.low : 0;
    pm.push(up > dn && up > 0 ? up : 0);
    mm.push(dn > up && dn > 0 ? dn : 0);
  });
  const atrV = wilder(tr), pS = wilder(pm), mS = wilder(mm);
  const pdi = atrV.map((a, i) => positive(a) && Number.isFinite(pS[i]) ? 100 * pS[i] / a : null);
  const mdi = atrV.map((a, i) => positive(a) && Number.isFinite(mS[i]) ? 100 * mS[i] / a : null);
  const dx = atrV.map((_, i) => {
    const p = pdi[i], m = mdi[i];
    if (!Number.isFinite(p) || !Number.isFinite(m)) return null;
    const t = p + m; return t > 0 ? 100 * Math.abs(p - m) / t : 0;
  });
  const adxV = wilder(dx);
  return candles.map((c, i) => {
    const prev20 = candles.slice(Math.max(0, i - 20), i);
    const qOk = Number.isFinite(c.quoteTurnover) && c.quoteTurnover >= 0 && prev20.every(x => Number.isFinite(x.quoteTurnover) && x.quoteTurnover >= 0);
    const vols = prev20.map(x => qOk ? x.quoteTurnover : x.volumeContracts);
    const base = vols.length === 20 && vols.every(v => Number.isFinite(v) && v >= 0) ? mean(vols) : null;
    const vol = qOk ? c.quoteTurnover : c.volumeContracts;
    return {
      ...c, ema9: e9[i], ema20: e20[i], ema50: e50[i], ema200: e200[i],
      rsi: rsiVals[i], macdHist: macd[i] - macdSig[i],
      atr: atrV[i], adx: adxV[i], plusDI: pdi[i], minusDI: mdi[i],
      volumeRatio: positive(base) && Number.isFinite(vol) && vol >= 0 ? vol / base : null,
    };
  });
}

export function extractDevelopingCandle(raw, closed, sec, asOf) {
  if (!Array.isArray(raw) || !closed?.length || !Number.isFinite(asOf)) return null;
  const exp = Math.floor(asOf / sec) * sec;
  const m = raw.map(r => normalizeCandle(r)).filter(c => c?.time === exp);
  if (m.length !== 1) return null;
  return { ...m[0], isLiveCandle: true, elapsedSeconds: Math.floor(asOf - exp), progressPct: Math.floor((asOf - exp) / sec * 100) };
}

export async function analyzeBtcDeep(asOf = Date.now() / 1000) {
  try {
    const [r4, r15] = await Promise.all([
      requestGate('candlesticks', { contract: 'BTC_USDT', interval: '4h', limit: 100 }),
      requestGate('candlesticks', { contract: 'BTC_USDT', interval: '15m', limit: 70 }),
    ]);
    const c4 = cleanCandles(r4, 14400, asOf), c15 = cleanCandles(r15, M15, asOf);
    if (!continuous(c4, 55, 14400, expectedLast(asOf, 14400)) || !continuous(c15, 30, M15, expectedLast(asOf, M15))) throw new Error('INCOMPLETE');
    const i4 = indicators(c4), i15 = indicators(c15);
    const l4 = i4.at(-1), l15 = i15.at(-1);
    let regime = 'NEUTRAL';
    if (l4.close > l4.ema50 && l4.ema20 > l4.ema50) regime = 'BULLISH';
    else if (l4.close < l4.ema50 && l4.ema20 < l4.ema50) regime = 'BEARISH';
    const labels = { BULLISH: 'صعودی', BEARISH: 'نزولی', NEUTRAL: 'خنثی' };
    return { regime, regimeFa: labels[regime], rsi4h: round(l4.rsi, 1), rsi15m: round(l15.rsi, 1), adx4h: round(l4.adx, 1), nextMoveForecast: 'جهت بعدی BTC قطعی نیست.', c4: i4, c15: i15 };
  } catch (e) {
    console.error('[BTC]', e.message);
    return { regime: 'UNKNOWN', regimeFa: 'نامشخص', nextMoveForecast: 'داده کافی نیست.', c4: [], c15: [] };
  }
}

export function formatInitialAiReport(c) {
  return ['نوع: ' + c.statusLabel, 'حد ضرر بر اساس کف/سقف ساختاری تعیین شده است.', 'این پیام سفارش واقعی ثبت نمی‌کند.'].join('\n');
}

// ==================== هسته اصلی: پیدا کردن کف و سقف‌های ساختاری ====================

function findStructuralPivots(hourly) {
  const pivots = [];
  const len = hourly.length;
  if (len < 10) return pivots;

  for (let i = 3; i < len - 3; i++) {
    const c = hourly[i];
    const rng = c.high - c.low;
    if (!positive(rng) || !positive(c.atr)) continue;

    const lowerWick = Math.min(c.open, c.close) - c.low;
    const upperWick = c.high - Math.max(c.open, c.close);
    const lowerRatio = lowerWick / rng;
    const upperRatio = upperWick / rng;

    // کف ساختاری: low کمتر از ۳ کندل قبل و بعد + شدوی بلند پایین
    const isPivotLow =
      c.low < hourly[i - 1].low && c.low < hourly[i - 2].low && c.low < hourly[i - 3].low &&
      c.low < hourly[i + 1].low && c.low < hourly[i + 2].low && c.low < hourly[i + 3].low &&
      lowerRatio >= 0.35;

    // سقف ساختاری: high بیشتر از ۳ کندل قبل و بعد + شدوی بلند بالا
    const isPivotHigh =
      c.high > hourly[i - 1].high && c.high > hourly[i - 2].high && c.high > hourly[i - 3].high &&
      c.high > hourly[i + 1].high && c.high > hourly[i + 2].high && c.high > hourly[i + 3].high &&
      upperRatio >= 0.35;

    if (isPivotLow) {
      // امتیازدهی به کیفیت کف
      let score = 30;
      if (lowerRatio >= 0.55) score += 15;
      if (lowerRatio >= 0.7) score += 10;
      if (c.rsi != null && c.rsi <= 35) score += 15;
      if (c.rsi != null && c.rsi <= 28) score += 5;
      if (c.volumeRatio != null && c.volumeRatio >= 1.5) score += 10;
      if (c.volumeRatio != null && c.volumeRatio >= 2.0) score += 5;
      // واگرایی مثبت RSI: قیمت کف جدید ولی RSI بالاتر از کف قبلی
      const prevLow = hourly.slice(Math.max(0, i - 15), i).reduce((min, x) => x.low < min.low ? x : min, hourly[i]);
      if (c.low <= prevLow.low && c.rsi != null && prevLow.rsi != null && c.rsi > prevLow.rsi + 3) score += 10;
      // بعد از کف، حرکت صعودی قوی شروع شده باشد
      const afterMove = i + 4 < len ? pctChange(c.close, hourly[i + 4].close) : null;
      if (afterMove != null && afterMove >= 2) score += 10;
      if (afterMove != null && afterMove >= 4) score += 5;

      pivots.push({ type: 'LOW', price: c.low, time: c.time, score, candle: c, afterMove });
    }

    if (isPivotHigh) {
      let score = 30;
      if (upperRatio >= 0.55) score += 15;
      if (upperRatio >= 0.7) score += 10;
      if (c.rsi != null && c.rsi >= 65) score += 15;
      if (c.rsi != null && c.rsi >= 72) score += 5;
      if (c.volumeRatio != null && c.volumeRatio >= 1.5) score += 10;
      if (c.volumeRatio != null && c.volumeRatio >= 2.0) score += 5;
      const prevHigh = hourly.slice(Math.max(0, i - 15), i).reduce((max, x) => x.high > max.high ? x : max, hourly[i]);
      if (c.high >= prevHigh.high && c.rsi != null && prevHigh.rsi != null && c.rsi < prevHigh.rsi - 3) score += 10;
      const afterMove = i + 4 < len ? pctChange(c.close, hourly[i + 4].close) : null;
      if (afterMove != null && afterMove <= -2) score += 10;
      if (afterMove != null && afterMove <= -4) score += 5;

      pivots.push({ type: 'HIGH', price: c.high, time: c.time, score, candle: c, afterMove });
    }
  }

  return pivots.filter(p => p.score >= CONFIG.MIN_PIVOT_SCORE).sort((a, b) => b.score - a.score);
}

function detectStructuralEntry(market, price) {
  const { pivots, atr1h, last5, previous5, c5 } = market;
  if (!pivots.length || !positive(atr1h)) return null;

  const results = [];

  for (const pivot of pivots) {
    if (pivot.type === 'LOW' && CONFIG.ENABLE_LONG) {
      const dist = price - pivot.price;
      const nearLow = dist >= 0 && dist <= CONFIG.NEAR_LEVEL_ATR * atr1h;
      const brokeLow = dist < 0 && Math.abs(dist) <= CONFIG.MAX_ENTRY_DRIFT_ATR * atr1h;

      if (!nearLow && !brokeLow) continue;

      // تأیید برگشت در تایم ۵ دقیقه
      const bullish5m = last5.close > last5.open;
      const longLowerWick = last5.high > last5.low &&
        (Math.min(last5.open, last5.close) - last5.low) / (last5.high - last5.low) >= 0.35;
      const volConfirm = market.volumeRatio5m != null && market.volumeRatio5m >= 1.2;

      if (nearLow && bullish5m && (longLowerWick || volConfirm)) {
        results.push({
          side: 'LONG',
          setup: 'STRUCTURAL_BOUNCE',
          label: 'برگشت از کف ساختاری (امتیاز ' + pivot.score + ')',
          pivotPrice: pivot.price,
          pivotScore: pivot.score,
          pivotTime: pivot.time,
          stop: pivot.price - atr1h * CONFIG.STOP_BELOW_PIVOT_ATR,
        });
      }

      if (brokeLow && bullish5m && longLowerWick && last5.close > pivot.price) {
        results.push({
          side: 'LONG',
          setup: 'STRUCTURAL_SWEEP',
          label: 'شکار استاپ زیر کف ساختاری و بازگشت (امتیاز ' + pivot.score + ')',
          pivotPrice: pivot.price,
          pivotScore: pivot.score,
          pivotTime: pivot.time,
          stop: last5.low - atr1h * CONFIG.STOP_BELOW_PIVOT_ATR,
        });
      }
    }

    if (pivot.type === 'HIGH' && CONFIG.ENABLE_SHORT) {
      const dist = pivot.price - price;
      const nearHigh = dist >= 0 && dist <= CONFIG.NEAR_LEVEL_ATR * atr1h;
      const brokeHigh = dist < 0 && Math.abs(dist) <= CONFIG.MAX_ENTRY_DRIFT_ATR * atr1h;

      if (!nearHigh && !brokeHigh) continue;

      const bearish5m = last5.close < last5.open;
      const longUpperWick = last5.high > last5.low &&
        (last5.high - Math.max(last5.open, last5.close)) / (last5.high - last5.low) >= 0.35;
      const volConfirm = market.volumeRatio5m != null && market.volumeRatio5m >= 1.2;

      if (nearHigh && bearish5m && (longUpperWick || volConfirm)) {
        results.push({
          side: 'SHORT',
          setup: 'STRUCTURAL_REJECT',
          label: 'برگشت از سقف ساختاری (امتیاز ' + pivot.score + ')',
          pivotPrice: pivot.price,
          pivotScore: pivot.score,
          pivotTime: pivot.time,
          stop: pivot.price + atr1h * CONFIG.STOP_BELOW_PIVOT_ATR,
        });
      }

      if (brokeHigh && bearish5m && longUpperWick && last5.close < pivot.price) {
        results.push({
          side: 'SHORT',
          setup: 'STRUCTURAL_SWEEP_SHORT',
          label: 'شکار استاپ بالای سقف ساختاری و بازگشت (امتیاز ' + pivot.score + ')',
          pivotPrice: pivot.price,
          pivotScore: pivot.score,
          pivotTime: pivot.time,
          stop: last5.high + atr1h * CONFIG.STOP_BELOW_PIVOT_ATR,
        });
      }
    }
  }

  if (!results.length) return null;
  return results.sort((a, b) => b.pivotScore - a.pivotScore)[0];
}

function findNextTarget(pivots, side, entryPrice) {
  if (side === 'LONG') {
    const highs = pivots.filter(p => p.type === 'HIGH' && p.price > entryPrice).sort((a, b) => a.price - b.price);
    return highs[0]?.price ?? null;
  } else {
    const lows = pivots.filter(p => p.type === 'LOW' && p.price < entryPrice).sort((a, b) => b.price - a.price);
    return lows[0]?.price ?? null;
  }
}

function riskReward(side, entry, stop, target) {
  const cost = CONFIG.FEE_RATE_PER_SIDE + CONFIG.SLIPPAGE_RATE_PER_SIDE;
  const risk = (side === 'LONG' ? entry - stop : stop - entry) + (entry + stop) * cost;
  const reward = (side === 'LONG' ? target - entry : entry - target) - (entry + target) * cost;
  return risk > 0 ? reward / risk : null;
}

function buildCandidate(market, entry, price, ticker, checkedAt, asOf, btc) {
  const long = entry.side === 'LONG';
  const atr = market.atr1h;
  const stop = entry.stop;
  const width = Math.min(atr * CONFIG.ENTRY_BAND_ATR, price * CONFIG.MAX_ENTRY_BAND_PCT / 100);
  const entryLow = price - width, entryHigh = price + width;
  const refEntry = long ? entryHigh : entryLow;
  const risk = Math.abs(refEntry - stop);

  if (!positive(entryLow) || !positive(stop) || (long ? stop >= entryLow : stop <= entryHigh) || !positive(risk) || risk / refEntry * 100 > CONFIG.MAX_STOP_PCT) return null;

  const nextTarget = findNextTarget(market.pivots, entry.side, price);
  const dir = long ? 1 : -1;
  const tp1 = nextTarget ?? refEntry + dir * risk * 1.5;
  const tp2 = nextTarget ? refEntry + dir * Math.abs(nextTarget - refEntry) * 1.5 : refEntry + dir * risk * 2.5;
  const tp3 = refEntry + dir * risk * 3.5;

  if (!positive(tp1) || !positive(tp2) || !positive(tp3)) return null;

  const rr1 = riskReward(entry.side, refEntry, stop, tp1);
  if (!Number.isFinite(rr1) || rr1 <= 0) return null;

  const targets = [tp1, tp2, tp3].map((t, i) => ({
    level: i + 1, price: t, zoneLow: t, zoneHigh: t,
    source: i === 0 && nextTarget ? 'STRUCTURAL_PIVOT' : 'HYPOTHETICAL_R',
    timeframes: [], touches: null,
    pct: round(Math.abs(t - refEntry) / refEntry * 100, 2),
    rrNet: round(riskReward(entry.side, refEntry, stop, t), 2),
  }));

  const coinCh = market.coinChange6hPct;
  const relBtc = Number.isFinite(coinCh) ? round(coinCh - btc.change6hPct, 2) : null;

  return {
    symbol: market.symbol, contract: market.symbol, side: entry.side,
    setup: entry.setup, stage: 'STRUCTURAL_ENTRY', strategyVersion: STRATEGY_VERSION,
    status: entry.side + '_ENTRY', statusLabel: entry.side + ' | ' + entry.label,
    isIntrabar: false, price, lastCheckedPrice: price, priceCheckedAt: checkedAt, quoteSourceTime: null,
    entryLow, entryHigh, referenceEntry: refEntry, entry: { low: entryLow, high: entryHigh, price },
    stopLoss: stop, stopLossPct: round(-risk / refEntry * 100, 2),
    tp1: targets[0].price, tp2: targets[1].price, tp3: targets[2].price,
    tp1Pct: targets[0].pct, tp2Pct: targets[1].pct, tp3Pct: targets[2].pct,
    takeProfits: targets, targetCount: 3,
    riskRewardToTp1: round(rr1, 2), riskRewardToTp2: round(targets[1].rrNet, 2), rr: round(targets[1].rrNet, 2),
    pivotPrice: entry.pivotPrice, pivotScore: entry.pivotScore, pivotTime: iso(entry.pivotTime),
    atr1h: atr, volumeRatio5m: market.volumeRatio5m == null ? null : round(market.volumeRatio5m, 2),
    coinChange6hPct: Number.isFinite(coinCh) ? round(coinCh, 2) : null,
    relativeToBtc6hPct: relBtc,
    quoteVolume24h: number(ticker?.volume_24h_quote) ?? market.quoteVolume24h,
    change24h: number(ticker?.change_percentage),
    triggerCandleTime: iso(market.last5.time), triggerCandleEndUtc: iso(market.last5.time + M5),
    dataAsOfUtc: iso(asOf), analyzedAt: checkedAt,
    validUntil: new Date(Date.parse(checkedAt) + CONFIG.ENTRY_VALID_MINUTES * 60000).toISOString(),
    reasons: [
      entry.label,
      'کف/سقف ساختاری در تایم ۱ ساعته با امتیاز ' + entry.pivotScore,
      'حد ضرر زیر/بالای سطح ساختاری (نه درصد ثابت)',
      market.volumeRatio5m != null ? 'حجم ۵ دقیقه: ' + round(market.volumeRatio5m, 2) + 'x' : 'حجم ۵ دقیقه: نامشخص',
    ],
    riskNote: 'هشدار اولیه؛ حرکت بزرگ تضمین نشده. حد ضرر بر اساس ساختار قیمت است.',
    score: entry.pivotScore, rankScore: entry.pivotScore, grade: entry.pivotScore >= 80 ? 'A+' : 'A',
    entryChecklist: { passedCount: 0, totalCount: 0, matchPct: 'محاسبه نشده', badgeLabel: entry.label, verdictTitle: 'ورود نزدیک سطح ساختاری', items: [] },
    liveInsight: {
      confidencePct: 'محاسبه نشده', movePhase: entry.label,
      manipulationStatus: 'نیت معامله‌گران از داده موجود مشخص نیست.',
      entryInstruction: 'هشدار اولیه؛ قیمت و ریسک را بررسی کنید. حد ضرر زیر کف ساختاری: ' + round(stop, 6),
      targetProjection: nextTarget ? 'هدف اول: سقف/کف ساختاری بعدی در ' + round(nextTarget, 6) : 'هدف اول: ۱.۵ برابر ریسک',
    },
    historyBehavior: { resiliencePct: 'نامشخص', beta: 'نامشخص', whenBtcNeutral: relBtc != null ? 'آلفا: ' + relBtc + '%' : 'نامشخص' },
    btcIntel: btc,
    dataQuality: { btcAvailable: true, volume5mAvailable: market.volumeRatio5m != null, quoteSourceTimeAvailable: false, recent3mComplete: false },
    recent3m: { available: false, sampleComplete: false },
    volume: { recent3m: { available: false, sampleComplete: false } },
    tradesObserved: 0, fundingRate: null, isSqueezeFuel: null,
    costAssumptions: { feeRatePerSide: CONFIG.FEE_RATE_PER_SIDE, slippageRatePerSide: CONFIG.SLIPPAGE_RATE_PER_SIDE, fundingIncludedInRR: false, spreadIncludedInRR: false },
  };
}

function btcSnapshot(hourly, asOf) {
  if (!continuous(hourly, 60, HOUR, expectedLast(asOf, HOUR))) return null;
  const calc = indicators(hourly), last = calc.at(-1);
  const c1 = pctChange(hourly.at(-2).close, hourly.at(-1).close);
  const c6 = pctChange(hourly.at(-7).close, hourly.at(-1).close);
  if (!Number.isFinite(c1) || !Number.isFinite(c6)) return null;
  let regime = 'NEUTRAL';
  if (last.close > last.ema50 && last.ema20 > last.ema50) regime = 'BULLISH';
  else if (last.close < last.ema50 && last.ema20 < last.ema50) regime = 'BEARISH';
  return { regime, regimeFa: { BULLISH: 'صعودی', BEARISH: 'نزولی', NEUTRAL: 'خنثی' }[regime], change1hPct: round(c1, 2), change6hPct: round(c6, 2), lastClosedHourEndUtc: iso(hourly.at(-1).time + HOUR), rsi4h: null, rsi15m: null, adx4h: null, nextMoveForecast: 'جهت بعدی BTC قطعی نیست.' };
}

function volumeRatio5m(candles) {
  if (candles.length < 21) return null;
  const v = candles.slice(-21, -1).map(c => c.volumeContracts);
  const last = candles.at(-1).volumeContracts;
  if (v.some(x => !Number.isFinite(x) || x < 0) || !Number.isFinite(last) || last < 0) return null;
  const base = median(v);
  return positive(base) ? last / base : null;
}

async function loadMarket(market, asOf) {
  const [r1h, r15, r5] = await Promise.all([
    requestGate('candlesticks', { contract: market.symbol, interval: '1h', limit: 80 }),
    requestGate('candlesticks', { contract: market.symbol, interval: '15m', limit: 20 }),
    requestGate('candlesticks', { contract: market.symbol, interval: '5m', limit: 25 }),
  ]);
  const h1 = cleanCandles(r1h, HOUR, asOf);
  const c15 = cleanCandles(r15, M15, asOf);
  const c5 = cleanCandles(r5, M5, asOf);

  if (!continuous(h1, 60, HOUR, expectedLast(asOf, HOUR))) return { symbol: market.symbol, errorCode: 'INCOMPLETE_1H' };
  if (!continuous(c5, 21, M5, expectedLast(asOf, M5))) return { symbol: market.symbol, errorCode: 'INCOMPLETE_5M' };

  const calcH = indicators(h1);
  const atr1h = calcH.at(-1).atr;
  if (!positive(atr1h)) return { symbol: market.symbol, errorCode: 'INVALID_ATR' };

  const pivots = findStructuralPivots(calcH);
  const last5 = c5.at(-1), previous5 = c5.at(-2);
  const c6h = continuous(c15, 25, M15, expectedLast(asOf, M15)) ? pctChange(c15.at(-25).close, c15.at(-1).close) : null;

  return { symbol: market.symbol, quoteVolume24h: market.quoteVolume24h, last5, previous5, c5, volumeRatio5m: volumeRatio5m(c5), pivots, atr1h, coinChange6hPct: c6h };
}

async function scanOnce() {
  const startedAt = Date.now(), asOf = startedAt / 1000;
  const [contractsRaw, tickersRaw, btcRaw] = await Promise.all([
    requestGate('contracts'), requestGate('tickers'),
    requestGate('candlesticks', { contract: 'BTC_USDT', interval: '1h', limit: 90 }),
  ]);
  const contracts = requireArray(contractsRaw, 'contracts');
  const tickers = requireArray(tickersRaw, 'tickers');
  const tickerMap = new Map(tickers.map(t => [t.contract, t]));
  const btcH = cleanCandles(btcRaw, HOUR, asOf);
  const btc = btcSnapshot(btcH, asOf);
  if (!btc) throw new Error('BTC_DATA_INCOMPLETE');

  const active = contracts.filter(c => typeof c?.name === 'string' && c.name.endsWith('_USDT') && c.status === 'trading' && c.in_delisting !== true);
  const liquid = active.map(c => { const t = tickerMap.get(c.name); const v = number(t?.volume_24h_quote); return !t || !positive(number(t.last)) || v == null || v < CONFIG.MIN_QUOTE_VOLUME_24H ? null : { symbol: c.name, quoteVolume24h: v }; }).filter(Boolean).sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
  const markets = CONFIG.SCAN_LIMIT > 0 ? liquid.slice(0, CONFIG.SCAN_LIMIT) : liquid;

  console.log('[SCAN]', 'Active:', active.length, '| Liquid:', liquid.length, '| Scanning:', markets.length, '| BTC:', btc.regime);

  const results = await mapPool(markets, CONFIG.CONCURRENCY, m => loadMarket(m, asOf));
  const freshTickers = requireArray(await requestGate('tickers'), 'fresh tickers');
  const checkedAtMs = Date.now(), checkedAt = new Date(checkedAtMs).toISOString(), checkedAtSec = checkedAtMs / 1000;
  const freshMap = new Map(freshTickers.map(t => [t.contract, t]));
  const scanAge = checkedAtSec - asOf;
  const fiveAge = checkedAtSec - (expectedLast(asOf, M5) + M5);
  const rolled = fiveAge >= M5;
  const fresh = scanAge >= 0 && scanAge <= CONFIG.MAX_SCAN_AGE_SECONDS && fiveAge >= 0 && !rolled;

  const filterStats = { GLOBAL: {}, LONG: {}, SHORT: {} };
  const count = (g, r) => { filterStats[g][r] = (filterStats[g][r] ?? 0) + 1; };
  const candidates = [], watchCandidates = [];
  let failed = 0, usable = 0;

  for (const r of results) {
    if (r?.__error) { failed++; count('GLOBAL', 'ERROR'); continue; }
    if (r?.errorCode) { count('GLOBAL', r.errorCode); continue; }
    if (!r) { failed++; continue; }
    usable++;
    const t = freshMap.get(r.symbol), p = number(t?.last);
    if (!positive(p)) { count('GLOBAL', 'BAD_PRICE'); continue; }
    if (!fresh) { count('GLOBAL', 'DATA_TOO_OLD'); continue; }

    const entry = detectStructuralEntry(r, p);
    if (entry) {
      const cand = buildCandidate(r, entry, p, t, checkedAt, asOf, btc);
      if (cand) candidates.push(cand);
      else count(entry.side, 'INVALID_RISK');
    } else {
      if (r.pivots.length > 0) {
        const nearest = r.pivots.reduce((best, pv) => {
          const d = Math.abs(p - pv.price);
          return d < best.d ? { d, pv } : best;
        }, { d: Infinity, pv: null });
        if (nearest.pv && nearest.d <= CONFIG.NEAR_LEVEL_ATR * 2 * r.atr1h) {
          watchCandidates.push({ symbol: r.symbol, side: nearest.pv.type === 'LOW' ? 'LONG' : 'SHORT', status: 'WATCH', price: p, level: nearest.pv.price, pivotScore: nearest.pv.score, priceCheckedAt: checkedAt, note: 'نزدیک سطح ساختاری' });
        }
      }
    }
  }

  candidates.sort((a, b) => (b.pivotScore ?? 0) - (a.pivotScore ?? 0));
  const ranked = candidates.map((c, i) => ({ ...c, rank: i + 1 }));

  const stats = {
    active: active.length, liquid: liquid.length, scanned: markets.length, success: usable, failed,
    candidates: ranked.length, longCandidates: ranked.filter(c => c.side === 'LONG').length, shortCandidates: ranked.filter(c => c.side === 'SHORT').length,
    watchCandidates: watchCandidates.length, scanAgeSeconds: round(scanAge, 1), fiveMinuteAgeSeconds: round(fiveAge, 1), durationMs: Date.now() - startedAt,
  };

  console.log('[FILTER STATS]', JSON.stringify(filterStats));
  console.log('[PREBREAK SUMMARY]', JSON.stringify(stats));
  for (const c of ranked) console.log('[PREBREAK CANDIDATE]', JSON.stringify({ symbol: c.symbol, side: c.side, setup: c.setup, stage: c.stage, price: c.lastCheckedPrice, pivotScore: c.pivotScore, priceCheckedAt: c.priceCheckedAt, triggerCandleEndUtc: c.triggerCandleEndUtc }));

  return {
    success: fresh && markets.length > 0 && usable > 0, exchange: 'GATE.IO', market: 'USDT FUTURES',
    strategyVersion: STRATEGY_VERSION, strategyConfig: CONFIG, marketRegime: btc.regime, btcIntel: btc,
    scannedAt: new Date().toISOString(), candidates: ranked, rankedCandidates: ranked, watchCandidates,
    filterStats, nearMisses: [], stats,
    dataQuality: { scanFresh: fresh, candleRolledDuringScan: rolled, quoteSourceTimeAvailable: false, scanPartial: failed > 0 },
  };
}

export async function scanGateMarkets() {
  const first = await scanOnce();
  if (!first?.dataQuality?.candleRolledDuringScan) return first;
  console.warn('[SCAN RETRY] 5m candle rolled; retrying once.');
  await sleep(2000);
  return await scanOnce();
}
