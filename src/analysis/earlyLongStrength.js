/**
 * src/analysis/earlyLongStrength.js
 *
 * Logic version 2.0
 *
 * Changes from 1.0:
 *   - MAX_FRESH8_MOVE  : 3%  -> 5%   (allow early momentum)
 *   - MIN_PRICE_POSITION: 50% -> 70% (allow mid-range entries)
 *   - Detailed rejection reasons for every skipped asset
 *   - Fixed default 15m candle array length requirement
 */

const LOGIC_VERSION = '2.0';

const RS_LOOKBACK = 96;
const RS_SMOOTH_WINDOW = 3;
const RANGE_LOOKBACK = 32;
const VOLUME_SHORT = 3;
const VOLUME_LONG = 20;
const VOLUME_PREV = 3;
const FRESHNESS_LOOKBACK = 8;
const SLOPE_WINDOW = 3;
const ACCELERATION_WINDOW = 3;

const MIN_RS_CURRENT = 0.000001;
const MAX_RS_VS_PEAK = 0.5;
const MIN_VOLUME_RATIO = 1.1;
const MAX_FRESH8_MOVE = 0.05;
const MIN_PRICE_POSITION = 0.7;

const STATE_THRESHOLDS = {
  STARTING: 75,
  BUILDING: 60,
  EMERGING: 45
};

function safeNumber(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((s, v) => s + v, 0) / values.length;
}

function linearSlope(values) {
  const n = values.length;
  if (n < 2) return 0;
  const meanX = (n - 1) / 2;
  const meanY = average(values);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - meanX;
    num += dx * (values[i] - meanY);
    den += dx * dx;
  }
  return den > 0 ? num / den : 0;
}

function rangeClamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeCandles(candles) {
  if (!Array.isArray(candles)) return [];

  return candles
    .map(c => {
      const rawTime = safeNumber(
        c?.time ?? c?.t ?? c?.timestamp,
        0
      );
      const time = rawTime > 0 && rawTime < 1e12
        ? rawTime * 1000
        : rawTime;
      return {
        time,
        open: safeNumber(c?.open ?? c?.o, 0),
        high: safeNumber(c?.high ?? c?.h, 0),
        low: safeNumber(c?.low ?? c?.l, 0),
        close: safeNumber(c?.close ?? c?.c, 0),
        volume: safeNumber(c?.volume ?? c?.v, 0)
      };
    })
    .filter(c => c.time > 0 && c.close > 0)
    .sort((a, b) => a.time - b.time);
}

function buildAlignedSeries(altCandles, btcCandles) {
  if (
    !Array.isArray(altCandles) ||
    !Array.isArray(btcCandles) ||
    altCandles.length < 2 ||
    btcCandles.length < 2
  ) {
    return [];
  }

  const btcByTime = new Map();
  for (const c of btcCandles) {
    btcByTime.set(c.time, c);
  }

  const aligned = [];

  for (let i = 1; i < altCandles.length; i++) {
    const alt = altCandles[i];
    const altPrev = altCandles[i - 1];
    const btc = btcByTime.get(alt.time);
    if (!btc) continue;

    let btcPrev = null;
    for (let j = i - 1; j >= 0; j--) {
      const candidate = btcByTime.get(altCandles[j].time);
      if (candidate) {
        btcPrev = candidate;
        break;
      }
    }

    if (!btcPrev || !altPrev.close || !btcPrev.close) continue;

    const altReturn = (alt.close - altPrev.close) / altPrev.close;
    const btcReturn = (btc.close - btcPrev.close) / btcPrev.close;
    const relReturn = altReturn - btcReturn;

    aligned.push({
      time: alt.time,
      altOpen: alt.open,
      altHigh: alt.high,
      altLow: alt.low,
      altClose: alt.close,
      altVolume: alt.volume,
      altReturn,
      btcReturn,
      relReturn
    });
  }

  return aligned;
}

function computeCurrentRS(series, window = RS_SMOOTH_WINDOW) {
  if (series.length < window) return 0;
  const recent = series.slice(-window);
  return recent.reduce((s, p) => s + p.relReturn, 0);
}

function computePeakRS(series, window = RS_SMOOTH_WINDOW, lookback = RS_LOOKBACK) {
  const usable = series.slice(-lookback);
  if (usable.length < window) return 0;

  let peak = -Infinity;
  for (let i = window; i <= usable.length; i++) {
    let sum = 0;
    for (let j = i - window; j < i; j++) sum += usable[j].relReturn;
    if (sum > peak) peak = sum;
  }
  return peak === -Infinity ? 0 : peak;
}

function computeSlope(series, window = SLOPE_WINDOW) {
  if (series.length < window) return 0;
  const values = series.slice(-window).map(p => p.relReturn);
  return linearSlope(values);
}

function computeAcceleration(series, window = ACCELERATION_WINDOW) {
  if (series.length < window * 2) return 0;
  const recent = series.slice(-window).map(p => p.relReturn);
  const prior = series.slice(-(window * 2), -window).map(p => p.relReturn);
  const recentSlope = linearSlope(recent);
  const priorSlope = linearSlope(prior);
  return recentSlope - priorSlope;
}

function computeVolumeInfo(series) {
  if (series.length < VOLUME_LONG) return null;

  const recent = series.slice(-VOLUME_SHORT);
  const baseline = series.slice(-VOLUME_LONG);
  const prev = series.slice(-(VOLUME_SHORT + VOLUME_PREV), -VOLUME_SHORT);

  if (!prev.length) return null;

  const avgRecent = average(recent.map(p => p.altVolume));
  const avgBaseline = average(baseline.map(p => p.altVolume));
  const avgPrev = average(prev.map(p => p.altVolume));

  if (avgBaseline <= 0) return null;

  return {
    avgRecent,
    avgBaseline,
    avgPrev,
    ratio3vs20: avgRecent / avgBaseline,
    ratio3vsPrev: avgPrev > 0 ? avgRecent / avgPrev : null
  };
}

function computePricePosition(series) {
  if (series.length < RANGE_LOOKBACK) return null;
  const range = series.slice(-RANGE_LOOKBACK);
  const hi = Math.max(...range.map(p => p.altHigh));
  const lo = Math.min(...range.map(p => p.altLow));
  if (hi <= lo) return null;
  const current = series[series.length - 1].altClose;
  return { rangeHigh: hi, rangeLow: lo, position: (current - lo) / (hi - lo) };
}

function computeFreshness(series) {
  if (series.length < FRESHNESS_LOOKBACK + 1) return null;
  const before = series[series.length - 1 - FRESHNESS_LOOKBACK].altClose;
  const current = series[series.length - 1].altClose;
  if (!before || before <= 0) return null;
  return (current - before) / before;
}

function classifyState(score) {
  if (score >= STATE_THRESHOLDS.STARTING) return 'STARTING';
  if (score >= STATE_THRESHOLDS.BUILDING) return 'BUILDING';
  if (score >= STATE_THRESHOLDS.EMERGING) return 'EMERGING';
  return 'WATCH';
}

export function analyzeAsset(symbol, altCandles, btcCandles) {
  const alt = normalizeCandles(altCandles);
  const btc = normalizeCandles(btcCandles);

  if (alt.length < RS_LOOKBACK) {
    return { rejected: true, reason: 'insufficient_alt_candles' };
  }
  if (btc.length < RS_LOOKBACK) {
    return { rejected: true, reason: 'insufficient_btc_candles' };
  }

  const series = buildAlignedSeries(alt, btc);
  if (series.length < RS_LOOKBACK - 1) {
    return { rejected: true, reason: 'aligned_series_too_short' };
  }

  const currentRS = computeCurrentRS(series);
  const peakRS = computePeakRS(series);

  if (currentRS <= MIN_RS_CURRENT) {
    return { rejected: true, reason: 'current_rs_not_positive' };
  }
  if (peakRS <= 0) {
    return { rejected: true, reason: 'no_peak_available' };
  }
  if (currentRS >= peakRS * MAX_RS_VS_PEAK) {
    return { rejected: true, reason: 'too_close_to_peak' };
  }

  const room = (peakRS - currentRS) / peakRS;

  const last = series[series.length - 1].relReturn;
  const prev = series[series.length - 2].relReturn;

  if (!(last > 0 && prev > 0)) {
    return { rejected: true, reason: 'last_two_rs_not_positive' };
  }
  if (!(last > prev)) {
    return { rejected: true, reason: 'rs_not_rising' };
  }

  const slope = computeSlope(series);
  const acceleration = computeAcceleration(series);

  if (acceleration <= 0) {
    return { rejected: true, reason: 'acceleration_not_positive' };
  }

  const volumeInfo = computeVolumeInfo(series);
  if (!volumeInfo) {
    return { rejected: true, reason: 'volume_insufficient_data' };
  }
  if (volumeInfo.ratio3vs20 < MIN_VOLUME_RATIO) {
    return { rejected: true, reason: 'volume_below_threshold' };
  }
  if (volumeInfo.ratio3vsPrev !== null && volumeInfo.ratio3vsPrev < 1) {
    return { rejected: true, reason: 'volume_not_growing' };
  }

  const pricePosition = computePricePosition(series);
  if (!pricePosition) {
    return { rejected: true, reason: 'price_range_insufficient' };
  }
  if (pricePosition.position > MIN_PRICE_POSITION) {
    return { rejected: true, reason: 'price_position_too_high' };
  }

  const freshness = computeFreshness(series);
  if (freshness === null) {
    return { rejected: true, reason: 'freshness_insufficient_data' };
  }
  if (Math.abs(freshness) > MAX_FRESH8_MOVE) {
    return { rejected: true, reason: 'freshness_too_high' };
  }

  const roomScore = rangeClamp(room, 0, 1) * 30;
  const slopeScore = rangeClamp(slope * 50000, 0, 1) * 25;
  const accelScore = rangeClamp(acceleration * 200000, 0, 1) * 15;
  const volumeScore = rangeClamp((volumeInfo.ratio3vs20 - 1) * 2, 0, 1) * 15;
  const freshScore = rangeClamp(
    (MAX_FRESH8_MOVE - Math.abs(freshness)) / MAX_FRESH8_MOVE,
    0, 1
  ) * 10;
  const positionScore = rangeClamp(1 - pricePosition.position, 0, 1) * 5;

  const score = Number(
    (roomScore + slopeScore + accelScore + volumeScore + freshScore + positionScore).toFixed(2)
  );

  const state = classifyState(score);

  return {
    rejected: false,
    candidate: {
      symbol,
      score,
      state,
      logicVersion: LOGIC_VERSION,
      currentRS: Number(currentRS.toFixed(8)),
      peakRS: Number(peakRS.toFixed(8)),
      roomPct: Number((room * 100).toFixed(2)),
      slope: Number(slope.toFixed(8)),
      acceleration: Number(acceleration.toFixed(8)),
      volumeRatio3vs20: Number(volumeInfo.ratio3vs20.toFixed(3)),
      volumeRatio3vsPrev: volumeInfo.ratio3vsPrev !== null
        ? Number(volumeInfo.ratio3vsPrev.toFixed(3))
        : null,
      pricePositionPct: Number((pricePosition.position * 100).toFixed(2)),
      fresh8CandlesPct: Number((freshness * 100).toFixed(3)),
      detectedAt: new Date().toISOString(),
      candles: series.map(p => [
        p.time,
        Number(p.altClose.toFixed(8)),
        Number(p.altVolume.toFixed(4)),
        Number(p.relReturn.toFixed(8))
      ])
    }
  };
}

export function analyzeEarlyLongCandidates(assets, btcCandles, limit = 30) {
  const btc = normalizeCandles(btcCandles);

  if (btc.length < RS_LOOKBACK) {
    return {
      generatedAt: new Date().toISOString(),
      timeframe: '15m',
      direction: 'LONG_ONLY',
      logicVersion: LOGIC_VERSION,
      btcCandles: [],
      candidates: [],
      rejectionBreakdown: { insufficient_btc_candles: Array.isArray(assets) ? assets.length : 0 },
      summary: {
        analyzed: Array.isArray(assets) ? assets.length : 0,
        qualified: 0,
        published: 0,
        btcCandleCount: btc.length,
        note: 'BTC candles below required lookback.'
      }
    };
  }

  const candidates = [];
  const rejections = {};
  const sourceAssets = Array.isArray(assets) ? assets : [];

  for (const asset of sourceAssets) {
    if (!asset?.symbol) {
      rejections['missing_symbol'] = (rejections['missing_symbol'] || 0) + 1;
      continue;
    }

    try {
      const result = analyzeAsset(asset.symbol, asset.candles, btc);
      if (result.rejected) {
        rejections[result.reason] = (rejections[result.reason] || 0) + 1;
      } else {
        candidates.push(result.candidate);
      }
    } catch (error) {
      rejections['exception'] = (rejections['exception'] || 0) + 1;
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const limited = candidates.slice(0, limit);

  return {
    generatedAt: new Date().toISOString(),
    timeframe: '15m',
    direction: 'LONG_ONLY',
    logicVersion: LOGIC_VERSION,
    btcCandles: btc.slice(-RS_LOOKBACK).map(c => [
      c.time,
      Number(c.close.toFixed(8)),
      Number(c.volume.toFixed(4))
    ]),
    candidates: limited,
    rejectionBreakdown: rejections,
    summary: {
      analyzed: sourceAssets.length,
      qualified: candidates.length,
      published: limited.length,
      btcCandleCount: btc.length,
      config: {
        logicVersion: LOGIC_VERSION,
        rsLookback: RS_LOOKBACK,
        maxRsVsPeak: MAX_RS_VS_PEAK,
        minVolumeRatio: MIN_VOLUME_RATIO,
        maxFresh8MovePct: MAX_FRESH8_MOVE * 100,
        minPricePositionBottom: MIN_PRICE_POSITION
      },
      stateThresholds: STATE_THRESHOLDS
    }
  };
}

export const EARLY_LONG_CONFIG = Object.freeze({
  logicVersion: LOGIC_VERSION,
  timeframe: '15m',
  direction: 'LONG_ONLY',
  rsLookback: RS_LOOKBACK,
  rsSmoothWindow: RS_SMOOTH_WINDOW,
  rangeLookback: RANGE_LOOKBACK,
  volumeShort: VOLUME_SHORT,
  volumeLong: VOLUME_LONG,
  freshnessLookback: FRESHNESS_LOOKBACK,
  slopeWindow: SLOPE_WINDOW,
  accelerationWindow: ACCELERATION_WINDOW,
  minRsCurrent: MIN_RS_CURRENT,
  maxRsVsPeak: MAX_RS_VS_PEAK,
  minVolumeRatio: MIN_VOLUME_RATIO,
  maxFresh8Move: MAX_FRESH8_MOVE,
  minPricePosition: MIN_PRICE_POSITION,
  stateThresholds: STATE_THRESHOLDS
});
