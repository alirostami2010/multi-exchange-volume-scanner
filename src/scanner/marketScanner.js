import {
  requestGate, normalizeCandle, requireArray,
  number, positive, round, mapPool, sleep,
} from '../services/gate.js';

export const STRATEGY_VERSION = 'gate-dual-mode-v1';
export const CONFIG = Object.freeze({
  MODE: 'DUAL', ENABLE_LONG: true, ENABLE_SHORT: true,
  MIN_QUOTE_VOLUME_24H: 1500000, SCAN_LIMIT: 0,
  TOP_COUNT: Number.MAX_SAFE_INTEGER, CONCURRENCY: 4,
  STRUCTURAL_LOOKBACK_HOURS: 72, MIN_PIVOT_SCORE: 60,
  NEAR_LEVEL_ATR: 0.6, MAX_ENTRY_DRIFT_ATR: 0.4,
  STOP_BELOW_PIVOT_ATR: 0.2, ENTRY_BAND_ATR: 0.05,
  MAX_ENTRY_BAND_PCT: 0.05, MAX_STOP_PCT: 5,
  MIN_STOP_PCT: 0.8, ENTRY_VALID_MINUTES: 10,
  FEE_RATE_PER_SIDE: 0.0006, SLIPPAGE_RATE_PER_SIDE: 0.0003,
  MAX_SCAN_AGE_SECONDS: 240, MAX_QUOTE_AGE_SECONDS: 60,
});

const HOUR = 3600, M15 = 900, M5 = 300;
const iso = s => new Date(s * 1000).toISOString();
const expLast = (a, s) => Math.floor(a / s) * s - s;
const mn = v => v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
const med = v => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pctCh = (a, b) => positive(a) && positive(b) ? ((b / a) - 1) * 100 : null;

function cleanCandles(raw, sec, asOf) {
  const rows = requireArray(raw, 'candlesticks'), map = new Map();
  for (const r of rows) {
    const t = number(r?.t);
    if (t == null || !Number.isInteger(t) || t % sec !== 0) throw new Error('BAD_TIME');
    if (t + sec > asOf) continue;
    const c = normalizeCandle(r);
    if (!c) throw new Error('BAD_CANDLE');
    const sig = JSON.stringify([c.open, c.high, c.low, c.close, c.volumeContracts, c.quoteTurnover]);
    const old = map.get(t);
    if (old && old.sig !== sig) throw new Error('CONFLICT');
    if (!old) map.set(t, { candle: c, sig });
  }
  return [...map.values()].map(x => x.candle).sort((a, b) => a.time - b.time);
}

function cont(candles, count, sec, last) {
  if (candles.length < count) return false;
  const r = candles.slice(-count);
  if (r.at(-1).time !== last) return false;
  for (let i = 1; i < r.length; i++) if (r[i].time - r[i - 1].time !== sec) return false;
  return true;
}

function ema(v, p) { if (!v.length) return []; const k = 2 / (p + 1); let pr = v[0]; return v.map((x, i) => (pr = i === 0 ? x : k * x + (1 - k) * pr)); }
function wilder(v, p = 14) { const o = new Array(v.length).fill(null); let pr = null, sd = []; v.forEach((x, i) => { if (!Number.isFinite(x)) { pr = null; sd = []; return; } if (pr == null) { sd.push(x); if (sd.length === p) { pr = mn(sd); o[i] = pr; } return; } pr = (pr * (p - 1) + x) / p; o[i] = pr; }); return o; }
function rsiCalc(closes, p = 14) {
  const o = new Array(closes.length).fill(null);
  if (closes.length <= p) return o;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = closes[i] - closes[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  g /= p; l /= p;
  const c = () => g === 0 && l === 0 ? 50 : l === 0 ? 100 : 100 - 100 / (1 + g / l);
  o[p] = c();
  for (let i = p + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; o[i] = c(); }
  return o;
}

export function indicators(candles) {
  if (!candles.length) return [];
  const cl = candles.map(c => c.close);
  const e9 = ema(cl, 9), e20 = ema(cl, 20), e50 = ema(cl, 50), e200 = ema(cl, 200);
  const e12 = ema(cl, 12), e26 = ema(cl, 26);
  const macd = cl.map((_, i) => e12[i] - e26[i]), mSig = ema(macd, 9), rV = rsiCalc(cl);
  const tr = [], pm = [], mm = [];
  candles.forEach((c, i) => { const p = candles[i - 1]; tr.push(p ? Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)) : c.high - c.low); const u = p ? c.high - p.high : 0, d = p ? p.low - c.low : 0; pm.push(u > d && u > 0 ? u : 0); mm.push(d > u && d > 0 ? d : 0); });
  const aV = wilder(tr), pS = wilder(pm), mS = wilder(mm);
  const pdi = aV.map((a, i) => positive(a) && Number.isFinite(pS[i]) ? 100 * pS[i] / a : null);
  const mdi = aV.map((a, i) => positive(a) && Number.isFinite(mS[i]) ? 100 * mS[i] / a : null);
  const dx = aV.map((_, i) => { const p = pdi[i], m = mdi[i]; if (!Number.isFinite(p) || !Number.isFinite(m)) return null; const t = p + m; return t > 0 ? 100 * Math.abs(p - m) / t : 0; });
  const adxV = wilder(dx);
  return candles.map((c, i) => {
    const p20 = candles.slice(Math.max(0, i - 20), i);
    const qOk = Number.isFinite(c.quoteTurnover) && c.quoteTurnover >= 0 && p20.every(x => Number.isFinite(x.quoteTurnover) && x.quoteTurnover >= 0);
    const vols = p20.map(x => qOk ? x.quoteTurnover : x.volumeContracts);
    const base = vols.length === 20 && vols.every(v => Number.isFinite(v) && v >= 0) ? mn(vols) : null;
    const vol = qOk ? c.quoteTurnover : c.volumeContracts;
    return { ...c, ema9: e9[i], ema20: e20[i], ema50: e50[i], ema200: e200[i], rsi: rV[i], macdHist: macd[i] - mSig[i], atr: aV[i], adx: adxV[i], plusDI: pdi[i], minusDI: mdi[i], volumeRatio: positive(base) && Number.isFinite(vol) && vol >= 0 ? vol / base : null };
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
    const [r4, r15] = await Promise.all([requestGate('candlesticks', { contract: 'BTC_USDT', interval: '4h', limit: 100 }), requestGate('candlesticks', { contract: 'BTC_USDT', interval: '15m', limit: 70 })]);
    const c4 = cleanCandles(r4, 14400, asOf), c15 = cleanCandles(r15, M15, asOf);
    if (!cont(c4, 55, 14400, expLast(asOf, 14400)) || !cont(c15, 30, M15, expLast(asOf, M15))) throw new Error('INCOMPLETE');
    const i4 = indicators(c4), i15 = indicators(c15), l4 = i4.at(-1);
    let regime = 'NEUTRAL';
    if (l4.close > l4.ema50 && l4.ema20 > l4.ema50) regime = 'BULLISH';
    else if (l4.close < l4.ema50 && l4.ema20 < l4.ema50) regime = 'BEARISH';
    return { regime, regimeFa: { BULLISH: 'صعودی', BEARISH: 'نزولی', NEUTRAL: 'خنثی' }[regime], rsi4h: round(l4.rsi, 1), rsi15m: round(i15.at(-1).rsi, 1), adx4h: round(l4.adx, 1), nextMoveForecast: 'جهت بعدی BTC قطعی نیست.', c4: i4, c15: i15 };
  } catch (e) { console.error('[BTC]', e.message); return { regime: 'UNKNOWN', regimeFa: 'نامشخص', nextMoveForecast: 'داده کافی نیست.', c4: [], c15: [] }; }
}

export function formatInitialAiReport(c) {
  const typeLabel = c.signalType === 'STRUCTURAL' ? '🟣 ساختاری' : '🔵 شکست';
  return [typeLabel + ' | ' + c.statusLabel, 'حد ضرر و اهداف بر اساس ساختار واقعی قیمت.', 'این پیام سفارش واقعی ثبت نمی‌کند.'].join('\n');
}

function findPivots(hourly) {
  const pivots = [], len = hourly.length;
  if (len < 10) return pivots;
  for (let i = 3; i < len - 3; i++) {
    const c = hourly[i], rng = c.high - c.low;
    if (!positive(rng) || !positive(c.atr)) continue;
    const lw = (Math.min(c.open, c.close) - c.low) / rng, uw = (c.high - Math.max(c.open, c.close)) / rng;
    const isLow = c.low < hourly[i-1].low && c.low < hourly[i-2].low && c.low < hourly[i-3].low && c.low < hourly[i+1].low && c.low < hourly[i+2].low && c.low < hourly[i+3].low && lw >= 0.35;
    const isHigh = c.high > hourly[i-1].high && c.high > hourly[i-2].high && c.high > hourly[i-3].high && c.high > hourly[i+1].high && c.high > hourly[i+2].high && c.high > hourly[i+3].high && uw >= 0.35;
    if (isLow) {
      let sc = 30;
      if (lw >= 0.55) sc += 15; if (lw >= 0.7) sc += 10;
      if (c.rsi <= 35) sc += 15; if (c.rsi <= 28) sc += 5;
      if (c.volumeRatio >= 1.5) sc += 10; if (c.volumeRatio >= 2) sc += 5;
      const prev = hourly.slice(Math.max(0, i - 15), i).reduce((m, x) => x.low < m.low ? x : m, hourly[i]);
      if (c.low <= prev.low && c.rsi > prev.rsi + 3) sc += 10;
      const af = i + 4 < len ? pctCh(c.close, hourly[i + 4].close) : null;
      if (af >= 2) sc += 10; if (af >= 4) sc += 5;
      pivots.push({ type: 'LOW', price: c.low, time: c.time, score: sc, afterMove: af });
    }
    if (isHigh) {
      let sc = 30;
      if (uw >= 0.55) sc += 15; if (uw >= 0.7) sc += 10;
      if (c.rsi >= 65) sc += 15; if (c.rsi >= 72) sc += 5;
      if (c.volumeRatio >= 1.5) sc += 10; if (c.volumeRatio >= 2) sc += 5;
      const prev = hourly.slice(Math.max(0, i - 15), i).reduce((m, x) => x.high > m.high ? x : m, hourly[i]);
      if (c.high >= prev.high && c.rsi < prev.rsi - 3) sc += 10;
      const af = i + 4 < len ? pctCh(c.close, hourly[i + 4].close) : null;
      if (af <= -2) sc += 10; if (af <= -4) sc += 5;
      pivots.push({ type: 'HIGH', price: c.high, time: c.time, score: sc, afterMove: af });
    }
  }
  return pivots.filter(p => p.score >= CONFIG.MIN_PIVOT_SCORE).sort((a, b) => b.score - a.score);
}

// ==================== سیستم ۱: ساختاری (کف/سقف) ====================
function detectStructural(mkt, price, btcCh6h) {
  const { pivots, atr1h, last5 } = mkt;
  if (!pivots.length || !positive(atr1h)) return null;
  const results = [];
  const relStr = Number.isFinite(mkt.coinChange6hPct) && Number.isFinite(btcCh6h) ? mkt.coinChange6hPct - btcCh6h : null;

  for (const pv of pivots) {
    if (pv.type === 'LOW' && CONFIG.ENABLE_LONG) {
      const dist = price - pv.price;
      const near = dist >= 0 && dist <= CONFIG.NEAR_LEVEL_ATR * atr1h;
      const sweep = dist < 0 && Math.abs(dist) <= CONFIG.MAX_ENTRY_DRIFT_ATR * atr1h;
      if (!near && !sweep) continue;
      const bull5 = last5.close > last5.open;
      const lw5 = last5.high > last5.low && (Math.min(last5.open, last5.close) - last5.low) / (last5.high - last5.low) >= 0.35;
      const volOk = mkt.volumeRatio5m >= 1.2;
      // برای لانگ: ارز باید قوی‌تر از BTC باشد (relStr > 0) یا BTC خنثی/صعودی
      const strongVsBtc = relStr == null || relStr > -0.5;
      if (!strongVsBtc) continue;
      if (near && bull5 && (lw5 || volOk)) {
        let sc = pv.score + (relStr != null && relStr > 1 ? 10 : 0) + (volOk ? 5 : 0);
        results.push({ side: 'LONG', setup: 'STRUCTURAL_BOUNCE', label: 'برگشت از کف ساختاری', pivotPrice: pv.price, pivotScore: sc, pivotTime: pv.time, stop: pv.price - atr1h * CONFIG.STOP_BELOW_PIVOT_ATR, relStr });
      }
      if (sweep && bull5 && lw5 && last5.close > pv.price) {
        let sc = pv.score + 10 + (relStr != null && relStr > 1 ? 10 : 0);
        results.push({ side: 'LONG', setup: 'STRUCTURAL_SWEEP', label: 'شکار استاپ زیر کف ساختاری', pivotPrice: pv.price, pivotScore: sc, pivotTime: pv.time, stop: last5.low - atr1h * CONFIG.STOP_BELOW_PIVOT_ATR, relStr });
      }
    }
    if (pv.type === 'HIGH' && CONFIG.ENABLE_SHORT) {
      const dist = pv.price - price;
      const near = dist >= 0 && dist <= CONFIG.NEAR_LEVEL_ATR * atr1h;
      const sweep = dist < 0 && Math.abs(dist) <= CONFIG.MAX_ENTRY_DRIFT_ATR * atr1h;
      if (!near && !sweep) continue;
      const bear5 = last5.close < last5.open;
      const uw5 = last5.high > last5.low && (last5.high - Math.max(last5.open, last5.close)) / (last5.high - last5.low) >= 0.35;
      const volOk = mkt.volumeRatio5m >= 1.2;
      // برای شورت: ارز باید ضعیف‌تر از BTC باشد (relStr < 0) یا BTC خنثی/نزولی
      const weakVsBtc = relStr == null || relStr < 0.5;
      if (!weakVsBtc) continue;
      if (near && bear5 && (uw5 || volOk)) {
        let sc = pv.score + (relStr != null && relStr < -1 ? 10 : 0) + (volOk ? 5 : 0);
        results.push({ side: 'SHORT', setup: 'STRUCTURAL_REJECT', label: 'برگشت از سقف ساختاری', pivotPrice: pv.price, pivotScore: sc, pivotTime: pv.time, stop: pv.price + atr1h * CONFIG.STOP_BELOW_PIVOT_ATR, relStr });
      }
      if (sweep && bear5 && uw5 && last5.close < pv.price) {
        let sc = pv.score + 10 + (relStr != null && relStr < -1 ? 10 : 0);
        results.push({ side: 'SHORT', setup: 'STRUCTURAL_SWEEP_S', label: 'شکار استاپ بالای سقف ساختاری', pivotPrice: pv.price, pivotScore: sc, pivotTime: pv.time, stop: last5.high + atr1h * CONFIG.STOP_BELOW_PIVOT_ATR, relStr });
      }
    }
  }
  return results.length ? results.sort((a, b) => b.pivotScore - a.pivotScore)[0] : null;
}

// ==================== سیستم ۲: شکست ====================
function detectBreakout(mkt, price, btcCh6h) {
  const { c15calc, atr1h, last5, previous5 } = mkt;
  if (!positive(atr1h)) return null;
  const relStr = Number.isFinite(mkt.coinChange6hPct) && Number.isFinite(btcCh6h) ? mkt.coinChange6hPct - btcCh6h : null;
  const results = [];
  const r24 = c15calc.slice(-24);
  if (r24.length < 24) return null;
  const high24 = Math.max(...r24.map(c => c.high)), low24 = Math.min(...r24.map(c => c.low));

  for (const side of ['LONG', 'SHORT']) {
    if (side === 'LONG' && !CONFIG.ENABLE_LONG) continue;
    if (side === 'SHORT' && !CONFIG.ENABLE_SHORT) continue;
    const level = side === 'LONG' ? high24 : low24;
    const beyond = side === 'LONG' ? price > level : price < level;
    if (!beyond) continue;
    const dist = Math.abs(price - level);
    if (dist > CONFIG.MAX_ENTRY_DRIFT_ATR * atr1h) continue;
    const dir5 = side === 'LONG' ? last5.close > last5.open : last5.close < last5.open;
    const prevBeyond = side === 'LONG' ? previous5.close > level : previous5.close < level;
    if (prevBeyond) continue;
    if (!dir5) continue;
    const volOk = mkt.volumeRatio5m >= 1.5;
    if (!volOk) continue;
    // فیلتر قدرت vs BTC برای شکست هم اعمال می‌شود
    if (side === 'LONG' && relStr != null && relStr < -1) continue;
    if (side === 'SHORT' && relStr != null && relStr > 1) continue;
    const strongDir = side === 'LONG' ? (relStr != null && relStr > 0) : (relStr != null && relStr < 0);
    let sc = 60 + (volOk ? 10 : 0) + (strongDir ? 10 : 0) + (mkt.volumeRatio5m >= 2 ? 5 : 0);
    results.push({ side, setup: 'BREAKOUT_5M', label: 'شکست سطح ۲۴ ساعته', pivotPrice: level, pivotScore: sc, pivotTime: last5.time, stop: side === 'LONG' ? level - atr1h * 0.15 : level + atr1h * 0.15, relStr });
  }
  return results.length ? results.sort((a, b) => b.pivotScore - a.pivotScore)[0] : null;
}

// ==================== اهداف پویا ====================
function dynamicTargets(pivots, side, entry, stop, atr, relStr) {
  const risk = Math.abs(entry - stop);
  if (!positive(risk)) return null;
  const dir = side === 'LONG' ? 1 : -1;
  const strengthMultiplier = relStr != null ? Math.min(1.5, Math.max(0.7, 1 + Math.abs(relStr) * 0.1)) : 1.0;

  const structuralTargets = side === 'LONG'
    ? pivots.filter(p => p.type === 'HIGH' && p.price > entry).sort((a, b) => a.price - b.price)
    : pivots.filter(p => p.type === 'LOW' && p.price < entry).sort((a, b) => b.price - a.price);

  let raw = [
    structuralTargets[0]?.price ?? entry + dir * risk * 1.2 * strengthMultiplier,
    structuralTargets[1]?.price ?? entry + dir * risk * 2.0 * strengthMultiplier,
    structuralTargets[2]?.price ?? entry + dir * risk * 3.0 * strengthMultiplier,
  ];

  raw = raw.filter(positive);
  if (raw.length < 3) {
    while (raw.length < 3) {
      const last = raw[raw.length - 1] ?? entry;
      raw.push(last + dir * risk * 1.0);
    }
  }
  raw.sort((a, b) => side === 'LONG' ? a - b : b - a);

  const cleaned = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const minGap = risk * 0.3;
    if (side === 'LONG' ? raw[i] >= cleaned.at(-1) + minGap : raw[i] <= cleaned.at(-1) - minGap) {
      cleaned.push(raw[i]);
    } else {
      cleaned.push(cleaned.at(-1) + dir * minGap);
    }
  }

  const tp1 = cleaned[0], tp2 = cleaned[1], tp3 = cleaned[2];
  if (!positive(tp1) || !positive(tp2) || !positive(tp3)) return null;
  if (side === 'LONG' && (tp1 >= tp2 || tp2 >= tp3)) return null;
  if (side === 'SHORT' && (tp1 <= tp2 || tp2 <= tp3)) return null;
  return [tp1, tp2, tp3];
}

function rrCalc(side, entry, stop, target) {
  const cost = CONFIG.FEE_RATE_PER_SIDE + CONFIG.SLIPPAGE_RATE_PER_SIDE;
  const r = (side === 'LONG' ? entry - stop : stop - entry) + (entry + stop) * cost;
  const rw = (side === 'LONG' ? target - entry : entry - target) - (entry + target) * cost;
  return r > 0 ? rw / r : null;
}

function buildCandidate(mkt, entry, price, ticker, checkedAt, asOf, btc, signalType) {
  const long = entry.side === 'LONG', atr = mkt.atr1h, stop = entry.stop;
  const w = Math.min(atr * CONFIG.ENTRY_BAND_ATR, price * CONFIG.MAX_ENTRY_BAND_PCT / 100);
  const eLow = price - w, eHigh = price + w, ref = long ? eHigh : eLow;
  const risk = Math.abs(ref - stop);
  const stopPct = risk / ref * 100;

  if (!positive(eLow) || !positive(stop) || (long ? stop >= eLow : stop <= eHigh) || !positive(risk) || stopPct > CONFIG.MAX_STOP_PCT || stopPct < CONFIG.MIN_STOP_PCT) return null;

  const tps = dynamicTargets(mkt.pivots, entry.side, ref, stop, atr, entry.relStr);
  if (!tps) return null;

  const rr1 = rrCalc(entry.side, ref, stop, tps[0]);
  if (!Number.isFinite(rr1) || rr1 <= 0) return null;

  const targets = tps.map((t, i) => ({
    level: i + 1, price: t, zoneLow: t, zoneHigh: t,
    source: i < (entry.side === 'LONG' ? mkt.pivots.filter(p => p.type === 'HIGH' && p.price > ref).length : mkt.pivots.filter(p => p.type === 'LOW' && p.price < ref).length) ? 'STRUCTURAL_PIVOT' : 'CALCULATED',
    timeframes: [], touches: null,
    pct: round(Math.abs(t - ref) / ref * 100, 2),
    rrNet: round(rrCalc(entry.side, ref, stop, t), 2),
  }));

  const coinCh = mkt.coinChange6hPct, relBtc = entry.relStr;
  const strengthLabel = relBtc != null ? (relBtc > 1 ? '💪 بسیار قوی‌تر از BTC' : relBtc > 0 ? '📈 قوی‌تر از BTC' : relBtc > -1 ? '📉 ضعیف‌تر از BTC' : '⚠️ بسیار ضعیف‌تر از BTC') : 'نامشخص';
  const typeLabel = signalType === 'STRUCTURAL' ? '🟣 ساختاری' : '🔵 شکست';

  return {
    symbol: mkt.symbol, contract: mkt.symbol, side: entry.side,
    setup: entry.setup, stage: signalType === 'STRUCTURAL' ? 'STRUCTURAL_ENTRY' : 'BREAKOUT_ENTRY',
    signalType, strategyVersion: STRATEGY_VERSION,
    status: entry.side + '_ENTRY', statusLabel: typeLabel + ' | ' + entry.side + ' | ' + entry.label,
    isIntrabar: false, price, lastCheckedPrice: price, priceCheckedAt: checkedAt, quoteSourceTime: null,
    entryLow: eLow, entryHigh: eHigh, referenceEntry: ref, entry: { low: eLow, high: eHigh, price },
    stopLoss: stop, stopLossPct: round(-stopPct, 2),
    tp1: targets[0].price, tp2: targets[1].price, tp3: targets[2].price,
    tp1Pct: targets[0].pct, tp2Pct: targets[1].pct, tp3Pct: targets[2].pct,
    takeProfits: targets, targetCount: 3,
    riskRewardToTp1: round(rr1, 2), riskRewardToTp2: round(targets[1].rrNet, 2), rr: round(targets[1].rrNet, 2),
    pivotPrice: entry.pivotPrice, pivotScore: entry.pivotScore, pivotTime: iso(entry.pivotTime),
    atr1h: atr, volumeRatio5m: mkt.volumeRatio5m == null ? null : round(mkt.volumeRatio5m, 2),
    coinChange6hPct: Number.isFinite(coinCh) ? round(coinCh, 2) : null,
    relativeToBtc6hPct: relBtc != null ? round(relBtc, 2) : null,
    strengthVsBtc: strengthLabel,
    quoteVolume24h: number(ticker?.volume_24h_quote) ?? mkt.quoteVolume24h,
    change24h: number(ticker?.change_percentage),
    triggerCandleTime: iso(mkt.last5.time), triggerCandleEndUtc: iso(mkt.last5.time + M5),
    dataAsOfUtc: iso(asOf), analyzedAt: checkedAt,
    validUntil: new Date(Date.parse(checkedAt) + CONFIG.ENTRY_VALID_MINUTES * 60000).toISOString(),
    reasons: [
      typeLabel + ': ' + entry.label,
      'کف/سقف ساختاری: ' + round(entry.pivotPrice, 6) + ' (امتیاز ' + entry.pivotScore + ')',
      'حد ضرر ساختاری: ' + round(stop, 6) + ' (' + round(stopPct, 2) + '%)',
      'قدرت vs BTC: ' + strengthLabel + (relBtc != null ? ' (' + round(relBtc, 2) + '%)' : ''),
      mkt.volumeRatio5m != null ? 'حجم ۵ دقیقه: ' + round(mkt.volumeRatio5m, 2) + 'x' : 'حجم: نامشخص',
    ],
    riskNote: 'هشدار اولیه؛ حد ضرر بر اساس ساختار قیمت. سفارش واقعی ثبت نمی‌شود.',
    score: entry.pivotScore, rankScore: entry.pivotScore + (signalType === 'STRUCTURAL' ? 5 : 0),
    grade: entry.pivotScore >= 80 ? 'A+' : entry.pivotScore >= 70 ? 'A' : 'B',
    entryChecklist: { passedCount: 0, totalCount: 0, matchPct: 'محاسبه نشده', badgeLabel: typeLabel + ' ' + entry.label, verdictTitle: 'ورود ' + typeLabel, items: [] },
    liveInsight: {
      confidencePct: 'محاسبه نشده', movePhase: entry.label,
      manipulationStatus: 'نیت معامله‌گران از داده موجود مشخص نیست.',
      entryInstruction: typeLabel + ' | حد ضرر: ' + round(stop, 6) + ' | قدرت vs BTC: ' + strengthLabel,
      targetProjection: targets[0].source === 'STRUCTURAL_PIVOT' ? 'هدف اول = سطح ساختاری واقعی' : 'هدف اول = محاسباتی',
    },
    historyBehavior: { resiliencePct: 'نامشخص', beta: 'نامشخص', whenBtcNeutral: relBtc != null ? 'آلفا: ' + round(relBtc, 2) + '%' : 'نامشخص' },
    btcIntel: btc,
    dataQuality: { btcAvailable: true, volume5mAvailable: mkt.volumeRatio5m != null, quoteSourceTimeAvailable: false, recent3mComplete: false },
    recent3m: { available: false, sampleComplete: false },
    volume: { recent3m: { available: false, sampleComplete: false } },
    tradesObserved: 0, fundingRate: null, isSqueezeFuel: null,
    costAssumptions: { feeRatePerSide: CONFIG.FEE_RATE_PER_SIDE, slippageRatePerSide: CONFIG.SLIPPAGE_RATE_PER_SIDE, fundingIncludedInRR: false, spreadIncludedInRR: false },
  };
}

function volRatio5m(candles) {
  if (candles.length < 21) return null;
  const v = candles.slice(-21, -1).map(c => c.volumeContracts), last = candles.at(-1).volumeContracts;
  if (v.some(x => !Number.isFinite(x) || x < 0) || !Number.isFinite(last) || last < 0) return null;
  const base = med(v); return positive(base) ? last / base : null;
}

function btcSnap(hourly, asOf) {
  if (!cont(hourly, 60, HOUR, expLast(asOf, HOUR))) return null;
  const c = indicators(hourly), last = c.at(-1);
  const c1 = pctCh(hourly.at(-2).close, hourly.at(-1).close), c6 = pctCh(hourly.at(-7).close, hourly.at(-1).close);
  if (!Number.isFinite(c1) || !Number.isFinite(c6)) return null;
  let r = 'NEUTRAL';
  if (last.close > last.ema50 && last.ema20 > last.ema50) r = 'BULLISH';
  else if (last.close < last.ema50 && last.ema20 < last.ema50) r = 'BEARISH';
  return { regime: r, regimeFa: { BULLISH: 'صعودی', BEARISH: 'نزولی', NEUTRAL: 'خنثی' }[r], change1hPct: round(c1, 2), change6hPct: round(c6, 2), lastClosedHourEndUtc: iso(hourly.at(-1).time + HOUR), rsi4h: null, rsi15m: null, adx4h: null, nextMoveForecast: 'جهت بعدی BTC قطعی نیست.' };
}

async function loadMarket(market, asOf) {
  const [r1h, r15, r5] = await Promise.all([
    requestGate('candlesticks', { contract: market.symbol, interval: '1h', limit: 80 }),
    requestGate('candlesticks', { contract: market.symbol, interval: '15m', limit: 30 }),
    requestGate('candlesticks', { contract: market.symbol, interval: '5m', limit: 25 }),
  ]);
  const h1 = cleanCandles(r1h, HOUR, asOf), c15 = cleanCandles(r15, M15, asOf), c5 = cleanCandles(r5, M5, asOf);
  if (!cont(h1, 60, HOUR, expLast(asOf, HOUR))) return { symbol: market.symbol, errorCode: 'INCOMPLETE_1H' };
  if (!cont(c5, 21, M5, expLast(asOf, M5))) return { symbol: market.symbol, errorCode: 'INCOMPLETE_5M' };
  const calcH = indicators(h1), atr1h = calcH.at(-1).atr;
  if (!positive(atr1h)) return { symbol: market.symbol, errorCode: 'INVALID_ATR' };
  const pivots = findPivots(calcH);
  const c15calc = cont(c15, 25, M15, expLast(asOf, M15)) ? indicators(c15) : [];
  const c6h = c15calc.length >= 25 ? pctCh(c15calc.at(-25).close, c15calc.at(-1).close) : null;
  return { symbol: market.symbol, quoteVolume24h: market.quoteVolume24h, last5: c5.at(-1), previous5: c5.at(-2), c5, volumeRatio5m: volRatio5m(c5), pivots, atr1h, c15calc, coinChange6hPct: c6h };
}

async function scanOnce() {
  const startedAt = Date.now(), asOf = startedAt / 1000;
  const [cR, tR, bR] = await Promise.all([requestGate('contracts'), requestGate('tickers'), requestGate('candlesticks', { contract: 'BTC_USDT', interval: '1h', limit: 90 })]);
  const contracts = requireArray(cR, 'contracts'), tickers = requireArray(tR, 'tickers');
  const tMap = new Map(tickers.map(t => [t.contract, t]));
  const btcH = cleanCandles(bR, HOUR, asOf), btc = btcSnap(btcH, asOf);
  if (!btc) throw new Error('BTC_INCOMPLETE');

  const active = contracts.filter(c => typeof c?.name === 'string' && c.name.endsWith('_USDT') && c.status === 'trading' && c.in_delisting !== true);
  const liquid = active.map(c => { const t = tMap.get(c.name), v = number(t?.volume_24h_quote); return !t || !positive(number(t.last)) || v == null || v < CONFIG.MIN_QUOTE_VOLUME_24H ? null : { symbol: c.name, quoteVolume24h: v }; }).filter(Boolean).sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
  const markets = CONFIG.SCAN_LIMIT > 0 ? liquid.slice(0, CONFIG.SCAN_LIMIT) : liquid;
  console.log('[SCAN]', 'Active:', active.length, '| Liquid:', liquid.length, '| Scanning:', markets.length, '| BTC:', btc.regime);

  const results = await mapPool(markets, CONFIG.CONCURRENCY, m => loadMarket(m, asOf));
  const fresh = requireArray(await requestGate('tickers'), 'fresh');
  const cMs = Date.now(), cAt = new Date(cMs).toISOString(), cSec = cMs / 1000;
  const fMap = new Map(fresh.map(t => [t.contract, t]));
  const sAge = cSec - asOf, fAge = cSec - (expLast(asOf, M5) + M5);
  const rolled = fAge >= M5, freshOk = sAge >= 0 && sAge <= CONFIG.MAX_SCAN_AGE_SECONDS && fAge >= 0 && !rolled;

  const fStats = { GLOBAL: {}, LONG: {}, SHORT: {} };
  const cnt = (g, r) => { fStats[g][r] = (fStats[g][r] ?? 0) + 1; };
  const candidates = [], watches = [];
  let failed = 0, usable = 0;

  for (const r of results) {
    if (r?.__error) { failed++; cnt('GLOBAL', 'ERROR'); continue; }
    if (r?.errorCode) { cnt('GLOBAL', r.errorCode); continue; }
    if (!r) { failed++; continue; }
    usable++;
    const t = fMap.get(r.symbol), p = number(t?.last);
    if (!positive(p)) { cnt('GLOBAL', 'BAD_PRICE'); continue; }
    if (!freshOk) { cnt('GLOBAL', 'DATA_TOO_OLD'); continue; }

    const struct = detectStructural(r, p, btc.change6hPct);
    if (struct) {
      const c = buildCandidate(r, struct, p, t, cAt, asOf, btc, 'STRUCTURAL');
      if (c) candidates.push(c); else cnt(struct.side, 'INVALID_RISK');
    }

    const brk = detectBreakout(r, p, btc.change6hPct);
    if (brk) {
      const c = buildCandidate(r, brk, p, t, cAt, asOf, btc, 'BREAKOUT');
      if (c) candidates.push(c); else cnt(brk.side, 'INVALID_RISK');
    }

    if (!struct && !brk && r.pivots.length > 0) {
      const near = r.pivots.reduce((b, pv) => { const d = Math.abs(p - pv.price); return d < b.d ? { d, pv } : b; }, { d: Infinity, pv: null });
      if (near.pv && near.d <= CONFIG.NEAR_LEVEL_ATR * 2 * r.atr1h) {
        watches.push({ symbol: r.symbol, side: near.pv.type === 'LOW' ? 'LONG' : 'SHORT', status: 'WATCH', price: p, level: near.pv.price, pivotScore: near.pv.score, priceCheckedAt: cAt });
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.signalType !== b.signalType) return a.signalType === 'STRUCTURAL' ? -1 : 1;
    if ((b.pivotScore ?? 0) !== (a.pivotScore ?? 0)) return (b.pivotScore ?? 0) - (a.pivotScore ?? 0);
    return (Math.abs(b.relativeToBtc6hPct ?? 0)) - (Math.abs(a.relativeToBtc6hPct ?? 0));
  });
  const ranked = candidates.map((c, i) => ({ ...c, rank: i + 1 }));

  const stats = {
    active: active.length, liquid: liquid.length, scanned: markets.length, success: usable, failed,
    candidates: ranked.length,
    longCandidates: ranked.filter(c => c.side === 'LONG').length,
    shortCandidates: ranked.filter(c => c.side === 'SHORT').length,
    structuralCandidates: ranked.filter(c => c.signalType === 'STRUCTURAL').length,
    breakoutCandidates: ranked.filter(c => c.signalType === 'BREAKOUT').length,
    strongVsBtc: ranked.filter(c => c.relativeToBtc6hPct != null && ((c.side === 'LONG' && c.relativeToBtc6hPct > 0) || (c.side === 'SHORT' && c.relativeToBtc6hPct < 0))).length,
    watchCandidates: watches.length,
    scanAgeSeconds: round(sAge, 1), fiveMinuteAgeSeconds: round(fAge, 1), durationMs: Date.now() - startedAt,
  };

  console.log('[FILTER STATS]', JSON.stringify(fStats));
  console.log('[DUAL SUMMARY]', JSON.stringify(stats));
  for (const c of ranked) console.log('[CANDIDATE]', JSON.stringify({ symbol: c.symbol, side: c.side, type: c.signalType, setup: c.setup, score: c.pivotScore, relBtc: c.relativeToBtc6hPct, price: c.lastCheckedPrice }));

  return {
    success: freshOk && markets.length > 0 && usable > 0, exchange: 'GATE.IO', market: 'USDT FUTURES',
    strategyVersion: STRATEGY_VERSION, strategyConfig: CONFIG, marketRegime: btc.regime, btcIntel: btc,
    scannedAt: new Date().toISOString(), candidates: ranked, rankedCandidates: ranked, watchCandidates: watches,
    filterStats: fStats, nearMisses: [], stats,
    dataQuality: { scanFresh: freshOk, candleRolledDuringScan: rolled, quoteSourceTimeAvailable: false, scanPartial: failed > 0 },
  };
}

export async function scanGateMarkets() {
  const first = await scanOnce();
  if (!first?.dataQuality?.candleRolledDuringScan) return first;
  console.warn('[SCAN RETRY] 5m candle rolled; retrying.');
  await sleep(2000);
  return await scanOnce();
}
