/**
 * src/scanner/marketScanner.js
 *
 * Gate futures structural scanner
 * Main execution timeframe: 15m
 * Context timeframes: 1h and 4h
 */

import {
  fetchCandles,
  fetchTickers as fetchGateTickers
} from '../services/gate.js';

const REQUEST_TIMEOUT_MS = 7000;
const CONCURRENT_WORKERS = 6;
const MIN_24H_VOLUME_USD = 800000;
const ENGINE_VERSION = 'STRUCTURAL_V3';

const EXCLUDED_PREFIXES = [
  'USDC_',
  'FDUSD_',
  'USDE_',
  'TUSD_',
  'BVOL_',
  'CVOL_',
  'SOXS_',
  'SOXL_',
  'SQQQ_',
  'TQQQ_',
  'SPY_',
  'QQQ_',
  'NVDA_',
  'TSLA_',
  'AAPL_',
  'MSFT_',
  'AMZN_',
  'COIN_',
  'MSTR_'
];

function createSmartFuel(value = 'BALANCED') {
  const target = {
    status: value,
    state: value,
    level: value,
    value,
    type: value,
    toString: () => String(value),
    valueOf: () => String(value),
    [Symbol.toPrimitive]: () => String(value)
  };

  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      return value;
    }
  });
}

function safeNumber(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function average(values) {
  if (!values.length) return 0;

  return values.reduce(
    (sum, value) => sum + value,
    0
  ) / values.length;
}

function median(values) {
  if (!values.length) return 0;

  const sorted = [...values].sort(
    (a, b) => a - b
  );

  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }

  return sorted[middle];
}

function clamp(value, minimum, maximum) {
  return Math.min(
    maximum,
    Math.max(minimum, value)
  );
}

function normalizeScore(value) {
  return Number(
    clamp(safeNumber(value, 0), 0, 100).toFixed(2)
  );
}

function roundPrice(value) {
  const number = safeNumber(value);
  if (number === null) return null;

  const magnitude = Math.abs(number);

  if (magnitude >= 1000) return Number(number.toFixed(2));
  if (magnitude >= 1) return Number(number.toFixed(4));
  if (magnitude >= 0.01) return Number(number.toFixed(6));

  return Number(number.toFixed(8));
}

function getDirectionalReturn(candles, count = 1) {
  if (
    !Array.isArray(candles) ||
    candles.length < count + 1
  ) {
    return 0;
  }

  const current = candles[candles.length - 1];
  const previous = candles[candles.length - 1 - count];

  if (!current || !previous || !previous.close) {
    return 0;
  }

  return (
    (current.close - previous.close) /
    previous.close
  );
}

function getAdaptiveAtr(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 3
  ) {
    const close =
      candles?.[candles.length - 1]?.close ?? 1;

    return close * 0.008;
  }

  const trueRanges = [];

  for (let index = 1; index < candles.length; index++) {
    const current = candles[index];
    const previous = candles[index - 1];

    trueRanges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  const recent = trueRanges.slice(
    -Math.min(trueRanges.length, 48)
  );

  const baseAtr = average(recent);

  const medianRange = median(
    recent.map(candle => candle.high - candle.low)
  );

  return Math.max(baseAtr, medianRange * 0.35);
}

function getAdaptiveVolatility(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 20
  ) {
    return {
      typical: 0,
      dispersion: 0,
      range: 0
    };
  }

  const returns = [];

  for (let index = 1; index < candles.length; index++) {
    const previous = candles[index - 1];
    const current = candles[index];

    if (!previous.close) continue;

    returns.push(
      Math.abs(
        (current.close - previous.close) /
        previous.close
      )
    );
  }

  const recent = returns.slice(-48);
  const typical = average(recent);

  const dispersion = average(
    recent.map(value => Math.abs(value - typical))
  );

  return {
    typical,
    dispersion,
    range: typical + dispersion
  };
}

function detectPivots(candles, lookback = 1) {
  const pivots = [];

  if (
    !Array.isArray(candles) ||
    candles.length < 5
  ) {
    return pivots;
  }

  for (
    let index = lookback;
    index < candles.length - lookback;
    index++
  ) {
    const candle = candles[index];

    let isHigh = true;
    let isLow = true;

    for (
      let offset = 1;
      offset <= lookback;
      offset++
    ) {
      const previous = candles[index - offset];
      const next = candles[index + offset];

      if (previous.high > candle.high) {
        isHigh = false;
      }

      if (previous.low < candle.low) {
        isLow = false;
      }

      if (next.high > candle.high) {
        isHigh = false;
      }

      if (next.low < candle.low) {
        isLow = false;
      }
    }

    if (isHigh) {
      pivots.push({
        type: 'HIGH',
        index,
        time: candle.time,
        price: candle.high
      });
    }

    if (isLow) {
      pivots.push({
        type: 'LOW',
        index,
        time: candle.time,
        price: candle.low
      });
    }
  }

  return pivots;
}

function clusterPriceLevels(
  levels,
  tolerance
) {
  if (!levels.length) return [];

  const sorted = [...levels].sort(
    (first, second) =>
      first.price - second.price
  );

  const clusters = [];

  for (const level of sorted) {
    const previous = clusters.at(-1);

    if (
      previous &&
      Math.abs(
        level.price - previous.center
      ) <= tolerance
    ) {
      previous.levels.push(level);

      previous.center =
        average(
          previous.levels.map(
            item => item.price
          )
        );

      previous.lastIndex = Math.max(
        previous.lastIndex,
        level.index
      );

      previous.lastInteractionAt =
        level.time;
    } else {
      clusters.push({
        center: level.price,
        levels: [level],
        lastIndex: level.index,
        lastInteractionAt: level.time
      });
    }
  }

  return clusters;
}

function mergeZones(zones) {
  if (!zones.length) return [];

  const sorted = [...zones].sort(
    (first, second) =>
      first.center - second.center
  );

  const merged = [];

  for (const zone of sorted) {
    const previous = merged.at(-1);

    if (!previous) {
      merged.push({
        ...zone,
        width:
          Math.max(
            0,
            zone.upper - zone.lower
          )
      });
      continue;
    }

    const overlap =
      Math.min(previous.upper, zone.upper) -
      Math.max(previous.lower, zone.lower);

    const smallestWidth = Math.min(
      previous.upper - previous.lower,
      zone.upper - zone.lower
    );

    if (
      overlap > 0 &&
      overlap >= smallestWidth * 0.5
    ) {
      previous.lower = Math.min(
        previous.lower,
        zone.lower
      );

      previous.upper = Math.max(
        previous.upper,
        zone.upper
      );

      previous.center =
        (previous.lower + previous.upper) / 2;

      previous.width =
        previous.upper - previous.lower;

      previous.touches += zone.touches;
      previous.reactions += zone.reactions;
      previous.breakAttempts += zone.breakAttempts;
      previous.lastInteractionAt =
        zone.lastInteractionAt;
    } else {
      merged.push({
        ...zone,
        width:
          Math.max(
            0,
            zone.upper - zone.lower
          )
      });
    }
  }

  return merged;
}

function buildZoneFromCluster(
  cluster,
  type,
  atr
) {
  const center = cluster.center;
  const padding = Math.max(
    atr * 0.25,
    atr * 0.1
  );

  return {
    lower: center - padding,
    upper: center + padding,
    center,
    width: padding * 2,
    touches: cluster.levels.length,
    reactions: 0,
    breakAttempts: 0,
    lastInteractionAt:
      cluster.lastInteractionAt,
    lastIndex: cluster.lastIndex,
    source:
      cluster.levels.length > 1
        ? `${type}_CLUSTER`
        : type
  };
}

function buildStructuralZones(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 20
  ) {
    return {
      demand: [],
      supply: []
    };
  }

  const atr = getAdaptiveAtr(candles);

  const pivots = detectPivots(
    candles,
    1
  );

  const pivotHighs = pivots.filter(
    pivot => pivot.type === 'HIGH'
  );

  const pivotLows = pivots.filter(
    pivot => pivot.type === 'LOW'
  );

  const highClusters = clusterPriceLevels(
    pivotHighs,
    Math.max(
      atr * 0.45,
      atr * 0.2
    )
  );

  const lowClusters = clusterPriceLevels(
    pivotLows,
    Math.max(
      atr * 0.45,
      atr * 0.2
    )
  );

  let supply = highClusters.map(
    cluster =>
      buildZoneFromCluster(
        cluster,
        'SUPPLY',
        atr
      )
  );

  let demand = lowClusters.map(
    cluster =>
      buildZoneFromCluster(
        cluster,
        'DEMAND',
        atr
      )
  );

  if (!supply.length) {
    const recent = candles.slice(-48);
    const highs = recent.map(
      candle => candle.high
    );

    const highsSorted = [...highs].sort(
      (first, second) =>
        second - first
    );

    const topBand = highsSorted.slice(
      0,
      Math.max(
        1,
        Math.ceil(highsSorted.length * 0.2)
      )
    );

    const supplyCenter =
      average(topBand);

    supply = [
      {
        lower:
          supplyCenter - atr * 0.3,
        upper:
          supplyCenter + atr * 0.3,
        center: supplyCenter,
        width: atr * 0.6,
        touches: topBand.length,
        reactions: 0,
        breakAttempts: 0,
        lastInteractionAt:
          candles[candles.length - 1]?.time,
        lastIndex:
          candles.length - 1,
        source: 'SUPPLY_RANGE'
      }
    ];
  }

  if (!demand.length) {
    const recent = candles.slice(-48);
    const lows = recent.map(
      candle => candle.low
    );

    const lowsSorted = [...lows].sort(
      (first, second) =>
        first - second
    );

    const bottomBand = lowsSorted.slice(
      0,
      Math.max(
        1,
        Math.ceil(lowsSorted.length * 0.2)
      )
    );

    const demandCenter =
      average(bottomBand);

    demand = [
      {
        lower:
          demandCenter - atr * 0.3,
        upper:
          demandCenter + atr * 0.3,
        center: demandCenter,
        width: atr * 0.6,
        touches: bottomBand.length,
        reactions: 0,
        breakAttempts: 0,
        lastInteractionAt:
          candles[candles.length - 1]?.time,
        lastIndex:
          candles.length - 1,
        source: 'DEMAND_RANGE'
      }
    ];
  }

  const scoreInteractions = (zone, type) => {
    for (const candle of candles) {
      const touched =
        candle.high >= zone.lower &&
        candle.low <= zone.upper;

      if (!touched) continue;

      zone.touches++;

      const rejected =
        type === 'SUPPLY'
          ? candle.close < zone.lower
          : candle.close > zone.upper;

      const broken =
        type === 'SUPPLY'
          ? candle.close > zone.upper
          : candle.close < zone.lower;

      if (rejected) zone.reactions++;
      if (broken) zone.breakAttempts++;
    }

    return zone;
  };

  supply.forEach(zone => scoreInteractions(zone, 'SUPPLY'));
  demand.forEach(zone => scoreInteractions(zone, 'DEMAND'));

  const zoneScore = zone => {
    const reactionStrength =
      zone.touches > 0
        ? zone.reactions / zone.touches
        : 0;

    const breakPressure =
      zone.touches > 0
        ? zone.breakAttempts / zone.touches
        : 0;

    const recency =
      Number.isFinite(zone.lastIndex)
        ? clamp(
            1 -
              (
                candles.length -
                1 -
                zone.lastIndex
              ) / candles.length,
            0,
            1
          )
        : 0.3;

    return (
      zone.reactions * 1.5 +
      zone.touches * 0.35 +
      reactionStrength * 4 -
      breakPressure * 2 +
      recency
    );
  };

  demand.sort(
    (a, b) => zoneScore(b) - zoneScore(a)
  );

  supply.sort(
    (a, b) => zoneScore(b) - zoneScore(a)
  );

  return {
    demand: demand.slice(0, 8),
    supply: supply.slice(0, 8)
  };
}
function detectStructureDirection(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 20
  ) {
    return {
      direction: 'NEUTRAL',
      strength: 0,
      location: 0.5,
      score: 0
    };
  }

  const atr = getAdaptiveAtr(candles);

  const highs = candles.map(
    candle => candle.high
  );

  const lows = candles.map(
    candle => candle.low
  );

  const currentClose =
    candles[candles.length - 1].close;

  const recentHigh = Math.max(
    ...highs.slice(-24)
  );

  const recentLow = Math.min(
    ...lows.slice(-24)
  );

  const range = Math.max(
    recentHigh - recentLow,
    atr
  );

  const location =
    (currentClose - recentLow) / range;

  const shortReturn =
    getDirectionalReturn(candles, 4);

  const mediumReturn =
    getDirectionalReturn(candles, 16);

  const bullish =
    shortReturn > 0 &&
    mediumReturn > 0;

  const bearish =
    shortReturn < 0 &&
    mediumReturn < 0;

  let direction = 'NEUTRAL';
  let strength = 0;

  if (bullish) {
    direction = 'BULLISH';

    strength = Math.min(
      1,
      Math.abs(shortReturn) * 18 +
      Math.abs(mediumReturn) * 8
    );
  } else if (bearish) {
    direction = 'BEARISH';

    strength = Math.min(
      1,
      Math.abs(shortReturn) * 18 +
      Math.abs(mediumReturn) * 8
    );
  } else {
    strength =
      1 -
      Math.abs(location - 0.5) * 2;
  }

  const safeStrength = safeNumber(
    strength,
    0
  );

  return {
    direction,
    strength: Number(
      safeStrength.toFixed(3)
    ),
    location: Number(
      safeNumber(location, 0.5).toFixed(3)
    ),
    score: normalizeScore(
      safeStrength * 100
    )
  };
}

function detectCompression(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 24
  ) {
    return {
      compressed: false,
      expansion: false,
      score: 0,
      compressionRatio: 1
    };
  }

  const recentRanges = candles
    .slice(-8)
    .map(candle => candle.high - candle.low);

  const previousRanges = candles
    .slice(-32, -8)
    .map(candle => candle.high - candle.low);

  if (
    !recentRanges.length ||
    !previousRanges.length
  ) {
    return {
      compressed: false,
      expansion: false,
      score: 0,
      compressionRatio: 1
    };
  }

  const recentAverage = average(recentRanges);
  const previousAverage = average(previousRanges);

  const compressionRatio =
    recentAverage /
    Math.max(
      previousAverage,
      Number.EPSILON
    );

  const compressed = compressionRatio < 0.82;
  const expansion = compressionRatio > 1.08;

  return {
    compressed,
    expansion,
    score: normalizeScore(
      compressed
        ? (1 - compressionRatio) * 100
        : Math.max(
            0,
            (compressionRatio - 0.82) * 100
          )
    ),
    compressionRatio: Number(
      compressionRatio.toFixed(3)
    )
  };
}

function calculateRelativeStrength(
  altCandles,
  btcCandles
) {
  const periods = {
    short: 4,
    medium: 16,
    long: 48
  };

  const result = {};

  for (
    const [name, count] of Object.entries(periods)
  ) {
    const altReturn =
      getDirectionalReturn(
        altCandles,
        count
      );

    const btcReturn =
      getDirectionalReturn(
        btcCandles,
        count
      );

    result[name] = {
      altReturn,
      btcReturn,
      excess: altReturn - btcReturn
    };
  }

  const weightedExcess =
    result.short.excess * 0.25 +
    result.medium.excess * 0.35 +
    result.long.excess * 0.4;

  const score = normalizeScore(
    50 + weightedExcess * 900
  );

  let label = 'NEUTRAL';

  if (score >= 70) {
    label = 'STRONG';
  } else if (score >= 58) {
    label = 'MODERATE';
  } else if (score <= 30) {
    label = 'WEAK';
  }

  return {
    score,
    label,
    excess: weightedExcess,
    periods: result
  };
}

function getDistanceInAtr(
  price,
  level,
  atr
) {
  if (
    !Number.isFinite(price) ||
    !Number.isFinite(level) ||
    !Number.isFinite(atr) ||
    atr <= 0
  ) {
    return Infinity;
  }

  return Math.abs(price - level) / atr;
}

function findNearestZone(
  zones,
  price,
  atr
) {
  const candidates = zones
    .map(zone => ({
      ...zone,
      distance: getDistanceInAtr(
        price,
        zone.center,
        atr
      )
    }))
    .filter(zone => Number.isFinite(zone.distance))
    .sort(
      (first, second) =>
        first.distance - second.distance
    );

  return candidates[0] ?? null;
}

function scoreZoneProximity(
  zone,
  price,
  atr
) {
  if (!zone) {
    return 0;
  }

  const distance = getDistanceInAtr(
    price,
    zone.center,
    atr
  );

  if (!Number.isFinite(distance)) {
    return 0;
  }

  const zoneWidthAtr =
    (zone.width ?? atr) /
    Math.max(atr, 1e-9);

  const adaptiveReach = Math.max(
    2.2,
    zoneWidthAtr + 1.1
  );

  const proximity = clamp(
    1 - distance / adaptiveReach,
    0,
    1
  );

  const reactionRatio =
    zone.touches > 0
      ? zone.reactions / zone.touches
      : 0;

  const reactionQuality = clamp(
    reactionRatio * 1.2,
    0,
    1
  );

  const recencyDistance =
    zone.lastInteractionAt
      ? Math.abs(
          Date.now() -
          new Date(zone.lastInteractionAt).getTime()
        )
      : 0;

  const recencyDays =
    recencyDistance /
    (24 * 60 * 60 * 1000);

  const recency = clamp(
    1 - recencyDays / 30,
    0,
    1
  );

  return normalizeScore(
    proximity * 55 +
    reactionQuality * 30 +
    recency * 15
  );
}

function detectRejection(
  candles,
  zone,
  direction
) {
  if (!zone || candles.length < 4) {
    return {
      detected: false,
      score: 0,
      candle: null
    };
  }

  const recent = candles.slice(-6);

  let best = null;
  let bestScore = 0;

  for (const candle of recent) {
    const range = candle.high - candle.low;

    if (range <= 0) {
      continue;
    }

    const lowerWick =
      Math.min(
        candle.open,
        candle.close
      ) - candle.low;

    const upperWick =
      candle.high -
      Math.max(
        candle.open,
        candle.close
      );

    const body = Math.abs(
      candle.close - candle.open
    );

    const wickRatio =
      direction === 'LONG'
        ? lowerWick / range
        : upperWick / range;

    const closedInside =
      direction === 'LONG'
        ? candle.close >= zone.lower
        : candle.close <= zone.upper;

    const swept =
      direction === 'LONG'
        ? candle.low <= zone.lower
        : candle.high >= zone.upper;

    const directionalBody =
      direction === 'LONG'
        ? candle.close > candle.open
        : candle.close < candle.open;

    let score = 0;

    if (swept) score += 25;
    if (closedInside) score += 25;
    if (directionalBody) score += 20;

    score += clamp(
      wickRatio * 30,
      0,
      30
    );

    score += clamp(
      (body / range) * 20,
      0,
      20
    );

    if (score > bestScore) {
      bestScore = score;
      best = candle;
    }
  }

  return {
    detected: bestScore >= 35,
    score: normalizeScore(bestScore),
    candle: best
  };
}

function detectEarlyStart(
  candles,
  direction
) {
  if (candles.length < 5) {
    return {
      detected: false,
      score: 0,
      volumeRatio: 1
    };
  }

  const current =
    candles[candles.length - 1];

  const previous =
    candles[candles.length - 2];

  const atr = getAdaptiveAtr(candles);

  const body = Math.abs(
    current.close - current.open
  );

  const range = current.high - current.low;

  const bodyRatio =
    range > 0
      ? body / range
      : 0;

  const directional =
    direction === 'LONG'
      ? current.close > current.open
      : current.close < current.open;

  const followThrough =
    direction === 'LONG'
      ? current.close >= previous.close
      : current.close <= previous.close;

  const distance = getDistanceInAtr(
    current.close,
    previous.close,
    atr
  );

  let score = 0;

  if (directional) score += 25;
  if (followThrough) score += 20;

  score += clamp(
    bodyRatio * 35,
    0,
    35
  );

  if (distance < 0.8) score += 20;

  const volumeAverage = average(
    candles
      .slice(-20, -1)
      .map(candle => candle.volume)
  );

  const volumeRatio =
    volumeAverage > 0
      ? current.volume / volumeAverage
      : 1;

  if (volumeRatio > 1.15) {
    score += 15;
  } else if (volumeRatio > 0.85) {
    score += 8;
  }

  return {
    detected: score >= 30,
    score: normalizeScore(score),
    volumeRatio: Number(
      volumeRatio.toFixed(3)
    )
  };
}

function findStructuralTarget(
  direction,
  entryPrice,
  oppositeZone
) {
  if (
    !oppositeZone ||
    !Number.isFinite(entryPrice)
  ) {
    return null;
  }

  const target =
    direction === 'LONG'
      ? oppositeZone.lower
      : oppositeZone.upper;

  if (
    !Number.isFinite(target) ||
    (
      direction === 'LONG' &&
      target <= entryPrice
    ) ||
    (
      direction === 'SHORT' &&
      target >= entryPrice
    )
  ) {
    return null;
  }

  return {
    price: target,
    zone: oppositeZone
  };
}

function buildAdaptiveMinimumRr(
  candles,
  entryPrice,
  stopPrice
) {
  const risk = Math.abs(
    entryPrice - stopPrice
  );

  if (
    !Number.isFinite(risk) ||
    risk <= 0
  ) {
    return {
      value: 0,
      risk: 0
    };
  }

  const volatility =
    getAdaptiveVolatility(candles);

  const compression =
    detectCompression(candles);

  const structuralNoise =
    volatility.dispersion * 12;

  const expansionPenalty =
    compression.expansion
      ? 0.2
      : 0;

  const minimumRr = clamp(
    0.65 +
    structuralNoise +
    expansionPenalty,
    0.65,
    1.8
  );

  return {
    value: Number(
      minimumRr.toFixed(3)
    ),
    risk,
    volatility,
    compression
  };
}

function calculateRMultiple(
  entry,
  stop,
  target
) {
  const risk = Math.abs(entry - stop);

  if (risk <= 0) {
    return 0;
  }

  return Math.abs(target - entry) / risk;
}

function getMarketPhase(
  structure,
  compression
) {
  if (
    structure.direction === 'BULLISH' &&
    compression.compressed
  ) {
    return 'BULLISH_COMPRESSION';
  }

  if (
    structure.direction === 'BEARISH' &&
    compression.compressed
  ) {
    return 'BEARISH_COMPRESSION';
  }

  if (structure.direction === 'BULLISH') {
    return 'BULLISH_TREND';
  }

  if (structure.direction === 'BEARISH') {
    return 'BEARISH_TREND';
  }

  return 'RANGING';
}

function isStrongRelativeStrength(
  relativeStrength,
  direction
) {
  if (direction === 'LONG') {
    return relativeStrength.score >= 52;
  }

  return relativeStrength.score <= 48;
}

function isOpposingBtcStrong(
  btcRegime,
  direction,
  structure1h,
  structure4h
) {
  const btcTrend =
    btcRegime?.trend ?? 'NEUTRAL';

  if (direction === 'LONG') {
    return (
      btcTrend === 'BEARISH' &&
      (
        structure1h.direction === 'BULLISH' ||
        structure4h.direction === 'BULLISH'
      )
    );
  }

  return (
    btcTrend === 'BULLISH' &&
    (
      structure1h.direction === 'BEARISH' ||
      structure4h.direction === 'BEARISH'
    )
  );
}

export class MarketScanner {
  constructor() {
    this.minVolumeUsd = MIN_24H_VOLUME_USD;
    this.diagnostics = [];
  }

  async safeFetch(url) {
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS
    );

    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json'
        },
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}`
        );
      }

      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  parseCandles(rawCandles) {
    if (!Array.isArray(rawCandles)) {
      return [];
    }

    return rawCandles
      .map(candle => {
        if (Array.isArray(candle)) {
          return {
            time: Number(candle[0]),
            volume: Number(candle[1]),
            close: Number(candle[2]),
            high: Number(candle[3]),
            low: Number(candle[4]),
            open: Number(candle[5])
          };
        }

        return {
          time: Number(
            candle.t ?? candle.time ?? 0
          ),
          volume: Number(
            candle.v ?? candle.volume ?? 0
          ),
          close: Number(
            candle.c ?? candle.close ?? 0
          ),
          high: Number(
            candle.h ?? candle.high ?? 0
          ),
          low: Number(
            candle.l ?? candle.low ?? 0
          ),
          open: Number(
            candle.o ?? candle.open ?? 0
          )
        };
      })
      .filter(candle =>
        candle.close > 0 &&
        candle.high > 0 &&
        candle.low > 0 &&
        !Number.isNaN(candle.close)
      )
      .sort(
        (first, second) =>
          first.time - second.time
      );
  }

  calculateAtr(
    candles,
    period = 14
  ) {
    if (
      !Array.isArray(candles) ||
      candles.length < period + 1
    ) {
      const close =
        candles?.[candles.length - 1]
          ?.close ?? 1;

      return close * 0.008;
    }

    const ranges = [];

    for (
      let index = 1;
      index < candles.length;
      index++
    ) {
      const current = candles[index];
      const previous = candles[index - 1];

      ranges.push(
        Math.max(
          current.high - current.low,
          Math.abs(
            current.high - previous.close
          ),
          Math.abs(
            current.low - previous.close
          )
        )
      );
    }

    return average(ranges.slice(-period));
  }

  async fetchTickers() {
    console.log(
      '[SCANNER] Fetching liquid crypto futures catalog...'
    );

    try {
      const tickers = await fetchGateTickers();

      if (!Array.isArray(tickers)) {
        return [];
      }

      const validTickers = tickers
        .filter(ticker => {
          const contract = ticker.contract ?? '';

          if (!contract.endsWith('_USDT')) {
            return false;
          }

          if (ticker.in_delisting === true) {
            return false;
          }

          for (
            const prefix of EXCLUDED_PREFIXES
          ) {
            if (
              contract.startsWith(prefix)
            ) {
              return false;
            }
          }

          if (
            contract.includes('_3L_') ||
            contract.includes('_3S_')
          ) {
            return false;
          }

          const volumeUsd = Number(
            ticker.volume_24h_quote ||
            ticker.volume24hUsd ||
            0
          );

          return (
            volumeUsd >= this.minVolumeUsd
          );
        })
        .map(ticker => ({
          contract: ticker.contract,
          symbol: ticker.contract,
          lastPrice: Number(
            ticker.last ?? 0
          ),
          change24h: Number(
            ticker.change_percentage ?? 0
          ),
          volume24hUsd: Number(
            ticker.volume_24h_quote ?? 0
          )
        }))
        .sort(
          (first, second) =>
            second.volume24hUsd -
            first.volume24hUsd
        );

      console.log(
        `[SCANNER] Selected ${validTickers.length} active crypto futures pairs.`
      );

      return validTickers;
    } catch (error) {
      console.error(
        `[SCANNER] Failed to fetch tickers: ${error.message}`
      );

      return [];
    }
  }

  async fetchCandles15m(
    contract,
    limit = 160
  ) {
    try {
      const candles = await fetchCandles(
        contract,
        '15m',
        limit
      );

      return candles.map(candle => ({
        ...candle,
        time:
          candle.time < 1e12
            ? candle.time * 1000
            : candle.time
      }));
    } catch {
      return [];
    }
  }

  async fetchMultiTimeframeCandles(
    contract
  ) {
    const [
      candles15m,
      candles1h,
      candles4h
    ] = await Promise.all([
      fetchCandles(contract, '15m', 160),
      fetchCandles(contract, '1h', 160),
      fetchCandles(contract, '4h', 160)
    ]);

    const normalize = candles =>
      candles.map(candle => ({
        ...candle,
        time:
          candle.time < 1e12
            ? candle.time * 1000
            : candle.time
      }));

    return {
      '15m': normalize(candles15m),
      '1h': normalize(candles1h),
      '4h': normalize(candles4h)
    };
  }

  createBtcProxy(data) {
    return new Proxy(data, {
      get(target, prop) {
        if (typeof prop === 'string') {
          const lower = prop.toLowerCase();

          if (lower.includes('fuel')) {
            return (
              target.marketMakerFuel ||
              createSmartFuel('BALANCED')
            );
          }

          if (lower.includes('trap')) {
            return (
              target.activeTrap ||
              'NO_ACTIVE_TRAP'
            );
          }
        }

        return Reflect.get(target, prop);
      }
    });
  }

  analyzeBtcStructure(candles) {
    const structure =
      detectStructureDirection(candles);

    const compression =
      detectCompression(candles);

    const safeForLong =
      structure.direction === 'BULLISH' ||
      (
        structure.direction === 'NEUTRAL' &&
        compression.compressed
      );

    const safeForShort =
      structure.direction === 'BEARISH' ||
      (
        structure.direction === 'NEUTRAL' &&
        compression.compressed
      );

    return {
      structure,
      compression,
      safeForLong,
      safeForShort
    };
  }

  async getBtcRegime() {
    try {
      const candles = await this.fetchCandles15m(
        'BTC_USDT',
        192
      );

      if (candles.length < 48) {
        return this.createBtcProxy({
          regime: 'UNKNOWN',
          trend: 'NEUTRAL',
          price: 0,
          change6h: 0,
          safeForLong: null,
          safeForShort: null,
          activeTrap: 'NO_ACTIVE_TRAP',
          marketMakerFuel:
            createSmartFuel('UNKNOWN'),
          fuel:
            createSmartFuel('UNKNOWN')
        });
      }

      const latest =
        candles[candles.length - 1];

      const past6h =
        candles[
          Math.max(0, candles.length - 24)
        ];

      const diff6h =
        past6h.close > 0
          ? (
              (latest.close - past6h.close) /
              past6h.close
            ) * 100
          : 0;

      const analysis =
        this.analyzeBtcStructure(candles);

      const trend =
        analysis.structure.direction;

      const regime =
        trend === 'BULLISH'
          ? 'TRENDING_BULLISH'
          : trend === 'BEARISH'
            ? 'TRENDING_BEARISH'
            : analysis.compression.compressed
              ? 'RANGING_COMPRESSION'
              : 'RANGING';

      const fuelString =
        analysis.structure.strength > 0.65
          ? 'ELEVATED'
          : analysis.structure.strength < 0.25
            ? 'LOW'
            : 'BALANCED';

      const smartFuel =
        createSmartFuel(fuelString);

      console.log(
        `[BTC REGIME] Price: $${latest.close} | Regime: ${regime} | Structural strength: ${analysis.structure.strength}`
      );

      return this.createBtcProxy({
        regime,
        trend,
        price: latest.close,
        change6h: Number(
          diff6h.toFixed(4)
        ),
        change24h: Number(
          diff6h.toFixed(4)
        ),
        diffPct: Number(
          diff6h.toFixed(4)
        ),
        safeForLong:
          analysis.safeForLong,
        safeForShort:
          analysis.safeForShort,
        isLongSafe:
          analysis.safeForLong,
        isShortSafe:
          analysis.safeForShort,
        phase: getMarketPhase(
          analysis.structure,
          analysis.compression
        ),
        structure:
          analysis.structure,
        compression:
          analysis.compression,
        activeTrap:
          'NO_ACTIVE_TRAP',
        marketMakerFuel:
          smartFuel,
        fuel: smartFuel
      });
    } catch {
      return this.createBtcProxy({
        regime: 'UNKNOWN',
        trend: 'NEUTRAL',
        price: 0,
        change6h: 0,
        safeForLong: null,
        safeForShort: null,
        activeTrap:
          'NO_ACTIVE_TRAP',
        marketMakerFuel:
          createSmartFuel('UNKNOWN'),
        fuel:
          createSmartFuel('UNKNOWN')
      });
    }
  }

  evaluate15mPurityStructure(
    contract,
    candles15m,
    btcRegime = null,
    context = {}
  ) {
    if (
      !Array.isArray(candles15m) ||
      candles15m.length < 48
    ) {
      return null;
    }

    const candles1h =
      context.candles1h ?? [];

    const candles4h =
      context.candles4h ?? [];

    const btcCandles15m =
      context.btcCandles15m ?? [];

    const current =
      candles15m[candles15m.length - 1];

    const previous =
      candles15m[candles15m.length - 2];

    const currentPrice = current.close;
    const atr15m = getAdaptiveAtr(candles15m);

    const structure15m =
      detectStructureDirection(candles15m);

    const structure1h =
      detectStructureDirection(candles1h);

    const structure4h =
      detectStructureDirection(candles4h);

    const compression15m =
      detectCompression(candles15m);

    const zones =
      buildStructuralZones(candles15m);

    const demandZone =
      findNearestZone(
        zones.demand,
        currentPrice,
        atr15m
      );

    const supplyZone =
      findNearestZone(
        zones.supply,
        currentPrice,
        atr15m
      );

    const relativeStrength =
      calculateRelativeStrength(
        candles15m,
        btcCandles15m
      );

    const longProximity =
      scoreZoneProximity(
        demandZone,
        currentPrice,
        atr15m
      );

    const shortProximity =
      scoreZoneProximity(
        supplyZone,
        currentPrice,
        atr15m
      );

    const longRejection =
      detectRejection(
        candles15m,
        demandZone,
        'LONG'
      );

    const shortRejection =
      detectRejection(
        candles15m,
        supplyZone,
        'SHORT'
      );

    const longStart =
      detectEarlyStart(
        candles15m,
        'LONG'
      );

    const shortStart =
      detectEarlyStart(
        candles15m,
        'SHORT'
      );

    const btcTrend =
      btcRegime?.trend ?? 'NEUTRAL';

    const btcAllowsLong =
      btcRegime?.safeForLong !== false;

    const btcAllowsShort =
      btcRegime?.safeForShort !== false;

    const evaluateLong = () => {
      const rejectionReason =
        !longRejection.detected
          ? 'rejection_not_detected'
          : null;

      const startReason =
        !longStart.detected
          ? 'early_start_not_detected'
          : null;

      const btcConflict =
        isOpposingBtcStrong(
          btcRegime,
          'LONG',
          structure1h,
          structure4h
        );

      if (!demandZone) {
        return {
          rejected: true,
          reason: 'no_demand_zone'
        };
      }

      if (
        !btcAllowsLong &&
        !btcConflict
      ) {
        return {
          rejected: true,
          reason: 'btc_not_allowing_long'
        };
      }

      if (
        btcConflict &&
        !isStrongRelativeStrength(
          relativeStrength,
          'LONG'
        )
      ) {
        return {
          rejected: true,
          reason:
            'btc_conflict_without_relative_strength'
        };
      }

      if (
        structure1h.direction === 'BEARISH' &&
        structure4h.direction === 'BEARISH'
      ) {
        return {
          rejected: true,
          reason:
            'higher_timeframes_bearish'
        };
      }

      if (rejectionReason) {
        return {
          rejected: true,
          reason: rejectionReason
        };
      }

      if (startReason) {
        return {
          rejected: true,
          reason: startReason
        };
      }

      if (
        longProximity < 25 &&
        longRejection.score < 55
      ) {
        return {
          rejected: true,
          reason:
            'insufficient_proximity_and_rejection'
        };
      }

      const stopPrice =
        demandZone.lower - atr15m * 0.2;

      const oppositeZone =
        findNearestZone(
          zones.supply.filter(
            zone => zone.center > currentPrice
          ),
          currentPrice,
          atr15m
        );

      const target =
        findStructuralTarget(
          'LONG',
          currentPrice,
          oppositeZone
        );

      if (!target) {
        return {
          rejected: true,
          reason: 'no_forward_target'
        };
      }

      const rr =
        calculateRMultiple(
          currentPrice,
          stopPrice,
          target.price
        );

      const minimumRr =
        buildAdaptiveMinimumRr(
          candles15m,
          currentPrice,
          stopPrice
        );

      if (rr < minimumRr.value) {
        return {
          rejected: true,
          reason:
            'rr_below_adaptive_minimum',
          rr,
          minimumRr:
            minimumRr.value
        };
      }

      const higherTimeframeBonus =
        structure1h.direction === 'BULLISH'
          ? 12
          : structure4h.direction === 'BULLISH'
            ? 7
            : 0;

      const compressionBonus =
        compression15m.compressed
          ? 10
          : 0;

      const conflictPenalty =
        !btcAllowsLong
          ? 12
          : 0;

      const purityScore =
        normalizeScore(
          longProximity * 0.35 +
          longRejection.score * 0.25 +
          longStart.score * 0.2 +
          relativeStrength.score * 0.2 -
          conflictPenalty +
          higherTimeframeBonus +
          compressionBonus
        );

      const marketPhase =
        getMarketPhase(
          structure15m,
          compression15m
        );

      const setupType =
        'LIQUIDITY_SWEEP_REVERSAL';

      const structuralReferenceId =
        `${demandZone.center.toFixed(8)}_${target.zone.center.toFixed(8)}`;

      const setupKey =
        `${contract}_LONG_${structuralReferenceId}`;

      const breakEvenTrigger =
        currentPrice +
        (
          (target.price - currentPrice) * 0.55
        );

      const risk = currentPrice - stopPrice;
      const reward = target.price - currentPrice;

      const initialStopLoss =
        roundPrice(stopPrice);

      const spotGainPct =
        currentPrice > 0
          ? (reward / currentPrice) * 100
          : 0;

      const slDistancePct =
        currentPrice > 0
          ? (risk / currentPrice) * 100
          : 0;

      return {
        rejected: false,
        signal: {
          id: `${contract}_LONG_${Date.now()}`,
          engineVersion: ENGINE_VERSION,
          setupKey,
          setupType,
          structuralReferenceId,
          symbol: contract,
          contract,
          direction: 'LONG',
          purityScore,
          confidenceScore: purityScore,
          entryPrice: roundPrice(currentPrice),
          entryMin: roundPrice(
            Math.min(
              currentPrice,
              demandZone.upper
            )
          ),
          entryMax: roundPrice(
            Math.max(
              currentPrice,
              demandZone.upper
            )
          ),
          entryZone: [
            roundPrice(demandZone.lower),
            roundPrice(demandZone.upper)
          ],
          structuralStop: initialStopLoss,
          stopLoss: initialStopLoss,
          initialStopLoss,
          targetPrice: roundPrice(target.price),
          singleTp: roundPrice(target.price),
          breakEvenTrigger: roundPrice(
            breakEvenTrigger
          ),
          rrRatio: Number(
            rr.toFixed(3)
          ),
          minimumRr: minimumRr.value,
          spotGainPct: Number(
            spotGainPct.toFixed(4)
          ),
          expectedProfitPct: Number(
            spotGainPct.toFixed(4)
          ),
          slDistancePct: Number(
            slDistancePct.toFixed(4)
          ),
          timeframe: '15m',
          contextTimeframes: [
            '1h',
            '4h'
          ],
          strategy:
            'Adaptive Liquidity Sweep + Early Structure Reversal',
          setupReason:
            demandZone.source === 'PIVOT_LOW'
              ? 'واکنش به ناحیه تقاضای ساختاری'
              : 'واکنش به کف ساختاری',
          reason:
            `واکنش به ناحیه تقاضای ساختاری نزدیک ${demandZone.center} و شروع حرکت صعودی بدون انتظار برای شکست مقاومت`,
          marketPhase,
          structure: {
            '15m': structure15m,
            '1h': structure1h,
            '4h': structure4h
          },
          compression: compression15m,
          relativeStrength,
          btcConflict: !btcAllowsLong,
          marketContext: {
            regime:
              btcRegime?.regime ?? null,
            trend: btcTrend,
            safeForLong:
              btcRegime?.safeForLong ?? null,
            safeForShort:
              btcRegime?.safeForShort ?? null,
            phase:
              btcRegime?.phase ?? null
          },
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
          events: [
            {
              timestamp: new Date().toISOString(),
              type: 'SIGNAL_ISSUED',
              title:
                '🟢 سیگنال خرید ساختاری صادر شد',
              description:
                `ورود در ${currentPrice} | حد ضرر: ${stopPrice} | هدف: ${target.price}`
            }
          ]
        }
      };
    };

    const evaluateShort = () => {
      const rejectionReason =
        !shortRejection.detected
          ? 'rejection_not_detected'
          : null;

      const startReason =
        !shortStart.detected
          ? 'early_start_not_detected'
          : null;

      const btcConflict =
        isOpposingBtcStrong(
          btcRegime,
          'SHORT',
          structure1h,
          structure4h
        );

      if (!supplyZone) {
        return {
          rejected: true,
          reason: 'no_supply_zone'
        };
      }

      if (
        !btcAllowsShort &&
        !btcConflict
      ) {
        return {
          rejected: true,
          reason:
            'btc_not_allowing_short'
        };
      }

      if (
        btcConflict &&
        !isStrongRelativeStrength(
          relativeStrength,
          'SHORT'
        )
      ) {
        return {
          rejected: true,
          reason:
            'btc_conflict_without_relative_strength'
        };
      }

      if (
        structure1h.direction === 'BULLISH' &&
        structure4h.direction === 'BULLISH'
      ) {
        return {
          rejected: true,
          reason:
            'higher_timeframes_bullish'
        };
      }

      if (rejectionReason) {
        return {
          rejected: true,
          reason: rejectionReason
        };
      }

      if (startReason) {
        return {
          rejected: true,
          reason: startReason
        };
      }

      if (
        shortProximity < 25 &&
        shortRejection.score < 55
      ) {
        return {
          rejected: true,
          reason:
            'insufficient_proximity_and_rejection'
        };
      }

      const stopPrice =
        supplyZone.upper + atr15m * 0.2;

      const oppositeZone =
        findNearestZone(
          zones.demand.filter(
            zone => zone.center < currentPrice
          ),
          currentPrice,
          atr15m
        );

      const target =
        findStructuralTarget(
          'SHORT',
          currentPrice,
          oppositeZone
        );

      if (!target) {
        return {
          rejected: true,
          reason: 'no_forward_target'
        };
      }

      const rr =
        calculateRMultiple(
          currentPrice,
          stopPrice,
          target.price
        );

      const minimumRr =
        buildAdaptiveMinimumRr(
          candles15m,
          currentPrice,
          stopPrice
        );

      if (rr < minimumRr.value) {
        return {
          rejected: true,
          reason:
            'rr_below_adaptive_minimum',
          rr,
          minimumRr:
            minimumRr.value
        };
      }

      const higherTimeframeBonus =
        structure1h.direction === 'BEARISH'
          ? 12
          : structure4h.direction === 'BEARISH'
            ? 7
            : 0;

      const compressionBonus =
        compression15m.compressed
          ? 10
          : 0;

      const conflictPenalty =
        !btcAllowsShort
          ? 12
          : 0;

      const purityScore =
        normalizeScore(
          shortProximity * 0.35 +
          shortRejection.score * 0.25 +
          shortStart.score * 0.2 +
          relativeStrength.score * 0.2 -
          conflictPenalty +
          higherTimeframeBonus +
          compressionBonus
        );

      const marketPhase =
        getMarketPhase(
          structure15m,
          compression15m
        );

      const setupType =
        'LIQUIDITY_SWEEP_REVERSAL';

      const structuralReferenceId =
        `${supplyZone.center.toFixed(8)}_${target.zone.center.toFixed(8)}`;

      const setupKey =
        `${contract}_SHORT_${structuralReferenceId}`;

      const breakEvenTrigger =
        currentPrice -
        (
          (currentPrice - target.price) * 0.55
        );

      const risk = stopPrice - currentPrice;
      const reward = currentPrice - target.price;

      const initialStopLoss =
        roundPrice(stopPrice);

      const spotGainPct =
        currentPrice > 0
          ? (reward / currentPrice) * 100
          : 0;

      const slDistancePct =
        currentPrice > 0
          ? (risk / currentPrice) * 100
          : 0;

      return {
        rejected: false,
        signal: {
          id: `${contract}_SHORT_${Date.now()}`,
          engineVersion: ENGINE_VERSION,
          setupKey,
          setupType,
          structuralReferenceId,
          symbol: contract,
          contract,
          direction: 'SHORT',
          purityScore,
          confidenceScore: purityScore,
          entryPrice: roundPrice(currentPrice),
          entryMin: roundPrice(
            Math.min(
              currentPrice,
              supplyZone.lower
            )
          ),
          entryMax: roundPrice(
            Math.max(
              currentPrice,
              supplyZone.lower
            )
          ),
          entryZone: [
            roundPrice(supplyZone.lower),
            roundPrice(supplyZone.upper)
          ],
          structuralStop: initialStopLoss,
          stopLoss: initialStopLoss,
          initialStopLoss,
          targetPrice: roundPrice(target.price),
          singleTp: roundPrice(target.price),
          breakEvenTrigger: roundPrice(
            breakEvenTrigger
          ),
          rrRatio: Number(
            rr.toFixed(3)
          ),
          minimumRr: minimumRr.value,
          spotGainPct: Number(
            spotGainPct.toFixed(4)
          ),
          expectedProfitPct: Number(
            spotGainPct.toFixed(4)
          ),
          slDistancePct: Number(
            slDistancePct.toFixed(4)
          ),
          timeframe: '15m',
          contextTimeframes: [
            '1h',
            '4h'
          ],
          strategy:
            'Adaptive Liquidity Sweep + Early Structure Reversal',
          setupReason:
            supplyZone.source === 'PIVOT_HIGH'
              ? 'واکنش به ناحیه عرضه ساختاری'
              : 'واکنش به سقف ساختاری',
          reason:
            `واکنش به ناحیه عرضه ساختاری نزدیک ${supplyZone.center} و شروع حرکت نزولی بدون انتظار برای شکست حمایت`,
          marketPhase,
          structure: {
            '15m': structure15m,
            '1h': structure1h,
            '4h': structure4h
          },
          compression: compression15m,
          relativeStrength,
          btcConflict: !btcAllowsShort,
          marketContext: {
            regime:
              btcRegime?.regime ?? null,
            trend: btcTrend,
            safeForLong:
              btcRegime?.safeForLong ?? null,
            safeForShort:
              btcRegime?.safeForShort ?? null,
            phase:
              btcRegime?.phase ?? null
          },
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
          events: [
            {
              timestamp: new Date().toISOString(),
              type: 'SIGNAL_ISSUED',
              title:
                '🔴 سیگنال فروش ساختاری صادر شد',
              description:
                `ورود در ${currentPrice} | حد ضرر: ${stopPrice} | هدف: ${target.price}`
            }
          ]
        }
      };
    };

    const longResult = evaluateLong();
    const shortResult = evaluateShort();

    const acceptedResults = [
      longResult,
      shortResult
    ].filter(
      result => !result.rejected
    );

    if (acceptedResults.length > 0) {
      return acceptedResults.sort(
        (first, second) =>
          (second.signal?.purityScore ?? 0) -
          (first.signal?.purityScore ?? 0)
      )[0].signal;
    }

    this.diagnostics.push({
      contract,
      long: longResult,
      short: shortResult,
      metrics: {
        longProximity,
        shortProximity,
        longRejection:
          longRejection.score,
        shortRejection:
          shortRejection.score,
        longStart:
          longStart.score,
        shortStart:
          shortStart.score,
        relativeStrength:
          relativeStrength.score,
        structure15m:
          structure15m.direction,
        structure1h:
          structure1h.direction,
        structure4h:
          structure4h.direction
      }
    });

    return null;
  }

  rankCandidates(candidates) {
    return [...candidates].sort(
      (first, second) => {
        if (
          second.purityScore !==
          first.purityScore
        ) {
          return (
            second.purityScore -
            first.purityScore
          );
        }

        return (
          (second.rrRatio ?? 0) -
          (first.rrRatio ?? 0)
        );
      }
    );
  }

  async scanMarket(
    providedTickers = null,
    providedBtcRegime = null
  ) {
    const startTime = Date.now();
    this.diagnostics = [];

    console.log(
      '\n======================================================'
    );
    console.log(
      '💎 [SCANNER] Starting adaptive multi-timeframe structural scan'
    );
    console.log(
      '======================================================'
    );

    const tickers =
      providedTickers &&
      Array.isArray(providedTickers) &&
      providedTickers.length > 0
        ? providedTickers
        : await this.fetchTickers();

    const btcRegime =
      providedBtcRegime ||
      await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
      console.warn(
        '[SCANNER] No active tickers available.'
      );

      return this.buildOmniResult(
        [],
        Date.now() - startTime
      );
    }

    const btcCandles15m =
      await this.fetchCandles15m(
        'BTC_USDT',
        192
      );

    console.log(
      `[SCANNER] Analyzing ${tickers.length} crypto futures pairs across 15m/1h/4h...`
    );

    const allDiscovered = [];
    let scannedCount = 0;

    for (
      let index = 0;
      index < tickers.length;
      index += CONCURRENT_WORKERS
    ) {
      const batch =
        tickers.slice(
          index,
          index + CONCURRENT_WORKERS
        );

      await Promise.all(
        batch.map(async ticker => {
          const contract =
            ticker.contract ?? ticker.symbol;

          if (!contract) return;

          try {
            const context =
              await this.fetchMultiTimeframeCandles(
                contract
              );

            if (
              !context['15m'] ||
              context['15m'].length < 48
            ) {
              return;
            }

            scannedCount++;

            const signal =
              this.evaluate15mPurityStructure(
                contract,
                context['15m'],
                btcRegime,
                {
                  ...context,
                  btcCandles15m
                }
              );

            if (signal) {
              allDiscovered.push(signal);
            }
          } catch (error) {
            console.error(
              `[SCANNER] ${contract} failed: ${error.message}`
            );
          }
        })
      );

      if (
        index + CONCURRENT_WORKERS <
        tickers.length
      ) {
        await new Promise(
          resolve => setTimeout(resolve, 80)
        );
      }
    }

    const durationMs =
      Date.now() - startTime;

    const rejectionCounts = {};

    for (
      const diagnostic of this.diagnostics
    ) {
      const reasons = [
        diagnostic.long?.reason,
        diagnostic.short?.reason
      ].filter(Boolean);

      for (const reason of reasons) {
        rejectionCounts[reason] =
          (rejectionCounts[reason] ?? 0) + 1;
      }
    }

    const topRejections =
      Object.entries(rejectionCounts)
        .sort(
          (first, second) =>
            second[1] - first[1]
        )
        .slice(0, 8);

    console.log(
      '\n[SCANNER DIAGNOSTICS] Most common rejection reasons:'
    );

    if (topRejections.length === 0) {
      console.log(
        '[SCANNER DIAGNOSTICS] No rejection diagnostics available.'
      );
    } else {
      for (
        const [reason, count] of topRejections
      ) {
        console.log(
          `[SCANNER DIAGNOSTICS] ${reason}: ${count}`
        );
      }
    }

    console.log(
      `\n[SCANNER] Completed in ${(durationMs / 1000).toFixed(1)}s.`
    );
    console.log(
      `[SCANNER] Analyzed ${scannedCount} pairs.`
    );
    console.log(
      `[SCANNER] Setups found: ${allDiscovered.length}`
    );

    const rankedPicks =
      this.rankCandidates(
        allDiscovered
      );

    rankedPicks.forEach(
      (pick, index) => {
        const badge =
          index === 0
            ? '🥇 [DIAMOND]'
            : index === 1
              ? '🥈 [GOLD]'
              : '🥉 [PRIME]';

        console.log(
          `[SETUP ${index + 1}] ${badge} ${pick.symbol} | ${pick.direction} | Score: ${pick.purityScore} | Entry: ${pick.entryPrice} | SL: ${pick.stopLoss} | TP: ${pick.targetPrice} | R:R: ${pick.rrRatio}`
        );
      }
    );

    if (rankedPicks.length === 0) {
      console.log(
        '[SCANNER] No structural reversal setup passed adaptive filters.'
      );
    }

    console.log(
      '======================================================\n'
    );

    return this.buildOmniResult(
      rankedPicks,
      durationMs
    );
  }

  buildOmniResult(
    picks,
    durationMs
  ) {
    const target = [...picks];

    target.candidates = picks;
    target.candidateSetups = picks;
    target.setups = picks;
    target.signals = picks;
    target.duration = durationMs;
    target.durationMs = durationMs;
    target.executionDurationMs = durationMs;
    target.count = picks.length;
    target.signalsCount = picks.length;
    target.engineVersion = ENGINE_VERSION;
    target.diagnostics = this.diagnostics;

    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'string') {
          const lower = prop.toLowerCase();

          if (
            lower.includes('duration') ||
            lower.includes('time')
          ) {
            return durationMs;
          }

          if (
            lower.includes('candidate') ||
            lower.includes('setup') ||
            lower.includes('signal')
          ) {
            if (
              lower.includes('count') ||
              lower.includes('length')
            ) {
              return picks.length;
            }

            return picks;
          }
        }

        return Reflect.get(
          obj,
          prop,
          receiver
        );
      }
    });
  }
}

export const marketScanner =
  new MarketScanner();

export async function getBtcRegime(
  ...args
) {
  return marketScanner.getBtcRegime(
    ...args
  );
}

export async function scanMarket(
  ...args
) {
  let tickers = null;
  let btcRegime = null;

  if (Array.isArray(args[0])) {
    tickers = args[0];
    btcRegime = args[1];
  } else if (
    args[0] &&
    typeof args[0] === 'object' &&
    args[0].regime
  ) {
    btcRegime = args[0];
    tickers =
      Array.isArray(args[1])
        ? args[1]
        : null;
  }

  return marketScanner.scanMarket(
    tickers,
    btcRegime
  );
}

export default marketScanner;
