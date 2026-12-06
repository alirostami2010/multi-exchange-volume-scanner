/**
 * src/scanner/marketScanner.js
 *
 * Adaptive structural reversal scanner.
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
const MAX_FINAL_SIGNALS = 10;
const MIN_ABSOLUTE_SCORE = 55;
const RELATIVE_SCORE_RATIO = 0.75;
const ENGINE_VERSION = 'STRUCTURAL_V6';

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

  if (
    !current ||
    !previous ||
    !previous.close
  ) {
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
      candles?.[candles.length - 1]
        ?.close ?? 1;

    return close * 0.008;
  }

  const trueRanges = [];

  for (
    let index = 1;
    index < candles.length;
    index++
  ) {
    const current = candles[index];
    const previous = candles[index - 1];

    trueRanges.push(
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

  const recent = trueRanges.slice(
    -Math.min(trueRanges.length, 48)
  );

  const baseline = average(recent);

  const recentRanges = candles
    .slice(-16)
    .map(candle =>
      candle.high - candle.low
    );

  const medianRange = average(recentRanges);

  return Math.max(
    baseline,
    medianRange * 0.45
  );
}

function getTypicalRange(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 10
  ) {
    return 0;
  }

  const recent = candles.slice(-20);

  return average(
    recent.map(candle =>
      Math.abs(
        candle.close - candle.open
      )
    )
  );
}

function detectStructure(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 20
  ) {
    return {
      direction: 'NEUTRAL',
      strength: 0,
      score: 0
    };
  }

  const shortReturn = getDirectionalReturn(
    candles,
    4
  );

  const mediumReturn = getDirectionalReturn(
    candles,
    16
  );

  let direction = 'NEUTRAL';
  let strength = 0;

  if (
    shortReturn > 0 &&
    mediumReturn > 0
  ) {
    direction = 'BULLISH';

    strength = Math.min(
      1,
      Math.abs(shortReturn) * 18 +
      Math.abs(mediumReturn) * 8
    );
  } else if (
    shortReturn < 0 &&
    mediumReturn < 0
  ) {
    direction = 'BEARISH';

    strength = Math.min(
      1,
      Math.abs(shortReturn) * 18 +
      Math.abs(mediumReturn) * 8
    );
  } else {
    strength =
      1 -
      Math.abs(shortReturn - mediumReturn) * 8;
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
      compressionRatio: 1
    };
  }

  const recentRanges = candles
    .slice(-8)
    .map(candle =>
      candle.high - candle.low
    );

  const previousRanges = candles
    .slice(-32, -8)
    .map(candle =>
      candle.high - candle.low
    );

  if (
    !recentRanges.length ||
    !previousRanges.length
  ) {
    return {
      compressed: false,
      expansion: false,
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

  return {
    compressed: compressionRatio < 0.82,
    expansion: compressionRatio > 1.08,
    compressionRatio: Number(
      compressionRatio.toFixed(3)
    )
  };
}

function calculateRelativeStrength(
  altCandles,
  btcCandles
) {
  const shortExcess =
    getDirectionalReturn(altCandles, 4) -
    getDirectionalReturn(btcCandles, 4);

  const mediumExcess =
    getDirectionalReturn(altCandles, 16) -
    getDirectionalReturn(btcCandles, 16);

  const longExcess =
    getDirectionalReturn(altCandles, 48) -
    getDirectionalReturn(btcCandles, 48);

  const weightedExcess =
    shortExcess * 0.25 +
    mediumExcess * 0.35 +
    longExcess * 0.4;

  const score = normalizeScore(
    50 + weightedExcess * 900
  );

  let label = 'NEUTRAL';

  if (score >= 70) label = 'STRONG';
  else if (score >= 58) label = 'MODERATE';
  else if (score <= 30) label = 'WEAK';

  return {
    score,
    label,
    weightedExcess
  };
}

function buildDemandZone(candles, atr) {
  const recent = candles.slice(-32);
  const lows = recent.map(candle => candle.low);
  const highs = recent.map(candle => candle.high);

  const sortedLows = [...lows].sort(
    (first, second) => first - second
  );

  const sortedHighs = [...highs].sort(
    (first, second) => second - first
  );

  const sampleSize = Math.max(
    2,
    Math.ceil(sortedLows.length * 0.18)
  );

  const lowBand = sortedLows.slice(
    0,
    sampleSize
  );

  const highBand = sortedHighs.slice(
    0,
    sampleSize
  );

  const demandCenter = average(lowBand);
  const supplyCenter = average(highBand);

  const demandPadding = Math.max(
    atr * 0.2,
    demandCenter * 0.001
  );

  const supplyPadding = Math.max(
    atr * 0.2,
    supplyCenter * 0.001
  );

  return {
    demand: {
      type: 'DEMAND',
      center: demandCenter,
      lower: demandCenter - demandPadding,
      upper: demandCenter + demandPadding,
      width: demandPadding * 2,
      touches: lowBand.length,
      source: 'RECENT_LOW_CLUSTER'
    },
    supply: {
      type: 'SUPPLY',
      center: supplyCenter,
      lower: supplyCenter - supplyPadding,
      upper: supplyCenter + supplyPadding,
      width: supplyPadding * 2,
      touches: highBand.length,
      source: 'RECENT_HIGH_CLUSTER'
    }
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

function scoreProximity(
  price,
  zone,
  atr
) {
  const distance = getDistanceInAtr(
    price,
    zone.center,
    atr
  );

  if (!Number.isFinite(distance)) {
    return 0;
  }

  const adaptiveReach = Math.max(
    1.5,
    zone.width / Math.max(atr, 1e-9) + 0.8
  );

  return normalizeScore(
    clamp(
      1 - distance / adaptiveReach,
      0,
      1
    ) * 100
  );
}

function detectReversalCandle(
  candles,
  zone,
  direction
) {
  if (candles.length < 4) {
    return {
      detected: false,
      score: 0,
      candle: null
    };
  }

  const current =
    candles[candles.length - 1];

  const previous =
    candles[candles.length - 2];

  const range = current.high - current.low;

  if (range <= 0) {
    return {
      detected: false,
      score: 0,
      candle: current
    };
  }

  const body = Math.abs(
    current.close - current.open
  );

  const lowerWick =
    Math.min(
      current.open,
      current.close
    ) - current.low;

  const upperWick =
    current.high -
    Math.max(
      current.open,
      current.close
    );

  const bodyRatio = body / range;

  const directionalBody =
    direction === 'LONG'
      ? current.close > current.open
      : current.close < current.open;

  const followThrough =
    direction === 'LONG'
      ? current.close >= previous.close
      : current.close <= previous.close;

  const touched =
    direction === 'LONG'
      ? current.low <= zone.upper &&
        current.high >= zone.lower
      : current.high >= zone.lower &&
        current.low <= zone.upper;

  const heldInside =
    direction === 'LONG'
      ? current.close >= zone.lower
      : current.close <= zone.upper;

  const wickRatio =
    direction === 'LONG'
      ? lowerWick / range
      : upperWick / range;

  let score = 0;

  if (touched) score += 30;
  if (heldInside) score += 25;
  if (directionalBody) score += 20;
  if (followThrough) score += 15;

  score += clamp(
    bodyRatio * 20,
    0,
    20
  );

  score += clamp(
    wickRatio * 15,
    0,
    15
  );

  return {
    detected: score >= 45,
    score: normalizeScore(score),
    candle: current
  };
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

function getOpposingTarget(
  direction,
  entryPrice,
  oppositeZone
) {
  if (!oppositeZone) {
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

  return target;
}

function hasIndependentStructure(
  direction,
  structure1h,
  structure4h
) {
  const expected =
    direction === 'LONG'
      ? 'BULLISH'
      : 'BEARISH';

  return (
    structure1h.direction === expected ||
    structure4h.direction === expected
  );
}

function isLongAlignedWithBtc(btcTrend) {
  return (
    btcTrend === 'BULLISH' ||
    btcTrend === 'NEUTRAL' ||
    btcTrend === 'UNKNOWN'
  );
}

function isShortAlignedWithBtc(btcTrend) {
  return (
    btcTrend === 'BEARISH' ||
    btcTrend === 'NEUTRAL' ||
    btcTrend === 'UNKNOWN'
  );
}

function calculateRiskParameters({
  direction,
  entryPrice,
  zone,
  atr,
  typicalRange,
  targetPrice
}) {
  const isLong = direction === 'LONG';

  const structuralStop = isLong
    ? zone.lower - atr * 0.2
    : zone.upper + atr * 0.2;

  const minimumRisk = Math.max(
    atr * 0.35,
    typicalRange * 0.65,
    entryPrice * 0.0015
  );

  const rawRisk = Math.abs(
    entryPrice - structuralStop
  );

  const finalRisk = Math.max(
    rawRisk,
    minimumRisk
  );

  const stopPrice = isLong
    ? entryPrice - finalRisk
    : entryPrice + finalRisk;

  const reward = Math.abs(
    targetPrice - entryPrice
  );

  const rrRatio = reward / finalRisk;

  return {
    stopPrice,
    rawRisk,
    finalRisk,
    reward,
    rrRatio
  };
}

function buildSignal({
  contract,
  direction,
  entryPrice,
  atr,
  typicalRange,
  zone,
  oppositeZone,
  targetPrice,
  proximityScore,
  reversalScore,
  relativeStrength,
  structure15m,
  structure1h,
  structure4h,
  compression,
  btcRegime
}) {
  const isLong = direction === 'LONG';

  const btcTrend =
    btcRegime?.trend ?? 'NEUTRAL';

  const aligned = isLong
    ? isLongAlignedWithBtc(btcTrend)
    : isShortAlignedWithBtc(btcTrend);

  const risk =
    calculateRiskParameters({
      direction,
      entryPrice,
      zone,
      atr,
      typicalRange,
      targetPrice
    });

  if (risk.rrRatio < 0.75) {
    return null;
  }

  const structureBonus =
    structure15m.direction === direction
      ? 12
      : 0;

  const higherTimeframeBonus =
    hasIndependentStructure(
      direction,
      structure1h,
      structure4h
    )
      ? 10
      : 0;

  const compressionBonus =
    compression.compressed
      ? 8
      : 0;

  const relativeBonus =
    (
      isLong
        ? relativeStrength.score >= 55
        : relativeStrength.score <= 45
    )
      ? 8
      : 0;

  const btcAlignmentBonus =
    aligned
      ? 12
      : 0;

  const btcConflictPenalty =
    aligned
      ? 0
      : 12;

  const rrQualityPenalty =
    risk.rrRatio > 8
      ? 4
      : risk.rrRatio > 5
        ? 2
        : 0;

  const purityScore = normalizeScore(
    proximityScore * 0.32 +
    reversalScore * 0.28 +
    relativeStrength.score * 0.18 +
    structureBonus +
    higherTimeframeBonus +
    compressionBonus +
    relativeBonus +
    btcAlignmentBonus -
    btcConflictPenalty -
    rrQualityPenalty
  );

  if (purityScore < MIN_ABSOLUTE_SCORE) {
    return null;
  }

  const structuralReferenceId =
    `${zone.center.toFixed(8)}_${oppositeZone.center.toFixed(8)}`;

  const setupKey =
    `${contract}_${direction}_${structuralReferenceId}`;

  const breakEvenTrigger = isLong
    ? entryPrice + risk.reward * 0.55
    : entryPrice - risk.reward * 0.55;

  const spotGainPct =
    entryPrice > 0
      ? (risk.reward / entryPrice) * 100
      : 0;

  const slDistancePct =
    entryPrice > 0
      ? (risk.finalRisk / entryPrice) * 100
      : 0;

  const initialStopLoss =
    roundPrice(risk.stopPrice);

  return {
    id: `${contract}_${direction}_${Date.now()}`,
    engineVersion: ENGINE_VERSION,
    setupKey,
    setupType: 'STRUCTURAL_REVERSAL',
    structuralReferenceId,
    symbol: contract,
    contract,
    direction,
    purityScore,
    confidenceScore: purityScore,
    entryPrice: roundPrice(entryPrice),
    entryMin: roundPrice(
      Math.min(entryPrice, zone.lower)
    ),
    entryMax: roundPrice(
      Math.max(entryPrice, zone.upper)
    ),
    entryZone: [
      roundPrice(zone.lower),
      roundPrice(zone.upper)
    ],
    structuralStop: initialStopLoss,
    stopLoss: initialStopLoss,
    initialStopLoss,
    targetPrice: roundPrice(targetPrice),
    singleTp: roundPrice(targetPrice),
    breakEvenTrigger: roundPrice(
      breakEvenTrigger
    ),
    rrRatio: Number(
      risk.rrRatio.toFixed(3)
    ),
    minimumRr: 0.75,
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
      'Adaptive Structural Reversal Near Market Boundary',
    setupReason: isLong
      ? 'واکنش نزدیک کف ساختاری و شروع حرکت صعودی'
      : 'واکنش نزدیک سقف ساختاری و شروع حرکت نزولی',
    reason: isLong
      ? `قیمت نزدیک ناحیه تقاضای ساختاری ${zone.center} قرار دارد و پیش از شکست مقاومت، شروع حرکت صعودی دیده می‌شود`
      : `قیمت نزدیک ناحیه عرضه ساختاری ${zone.center} قرار دارد و پیش از شکست حمایت، شروع حرکت نزولی دیده می‌شود`,
    marketPhase: getMarketPhase(
      structure15m,
      compression
    ),
    structure: {
      '15m': structure15m,
      '1h': structure1h,
      '4h': structure4h
    },
    compression,
    relativeStrength,
    btcAlignment: {
      aligned,
      trend: btcTrend,
      conflict: !aligned
    },
    structureZone: {
      type: zone.type,
      center: roundPrice(zone.center),
      lower: roundPrice(zone.lower),
      upper: roundPrice(zone.upper),
      source: zone.source
    },
    targetZone: {
      type: oppositeZone.type,
      center: roundPrice(oppositeZone.center),
      lower: roundPrice(oppositeZone.lower),
      upper: roundPrice(oppositeZone.upper),
      source: oppositeZone.source
    },
    marketContext: {
      regime: btcRegime?.regime ?? null,
      trend: btcTrend,
      safeForLong:
        btcRegime?.safeForLong ?? null,
      safeForShort:
        btcRegime?.safeForShort ?? null,
      phase: btcRegime?.phase ?? null
    },
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
    events: [
      {
        timestamp: new Date().toISOString(),
        type: 'SIGNAL_ISSUED',
        title: isLong
          ? '🟢 سیگنال خرید ساختاری صادر شد'
          : '🔴 سیگنال فروش ساختاری صادر شد',
        description:
          `ورود در ${entryPrice} | حد ضرر: ${risk.stopPrice} | هدف: ${targetPrice}`
      }
    ]
  };
}

export class MarketScanner {
  constructor() {
    this.minVolumeUsd = MIN_24H_VOLUME_USD;
    this.diagnostics = [];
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
              target.marketMakerFuel ??
              'BALANCED'
            );
          }

          if (lower.includes('trap')) {
            return (
              target.activeTrap ??
              'NO_ACTIVE_TRAP'
            );
          }
        }

        return Reflect.get(
          target,
          prop
        );
      }
    });
  }

  analyzeBtcStructure(candles) {
    const structure = detectStructure(candles);
    const compression = detectCompression(candles);

    const safeForLong =
      structure.direction === 'BEARISH'
        ? false
        : true;

    const safeForShort =
      structure.direction === 'BULLISH'
        ? false
        : true;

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
          marketMakerFuel: 'UNKNOWN',
          fuel: 'UNKNOWN'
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
          analysis.structure.strength > 0.65
            ? 'ELEVATED'
            : analysis.structure.strength < 0.25
              ? 'LOW'
              : 'BALANCED',
        fuel:
          analysis.structure.strength > 0.65
            ? 'ELEVATED'
            : analysis.structure.strength < 0.25
              ? 'LOW'
              : 'BALANCED'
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
          'UNKNOWN',
        fuel: 'UNKNOWN'
      });
    }
  }

  evaluateStructuralSetup(
    contract,
    candles15m,
    btcRegime,
    context
  ) {
    if (
      !Array.isArray(candles15m) ||
      candles15m.length < 32
    ) {
      return {
        rejected: true,
        reason: 'insufficient_15m_candles'
      };
    }

    const current =
      candles15m[candles15m.length - 1];

    const entryPrice = current.close;
    const atr = getAdaptiveAtr(candles15m);
    const typicalRange = getTypicalRange(candles15m);

    const zones = buildDemandZone(
      candles15m,
      atr
    );

    const structure15m = detectStructure(candles15m);
    const structure1h = detectStructure(
      context.candles1h ?? []
    );
    const structure4h = detectStructure(
      context.candles4h ?? []
    );
    const compression = detectCompression(
      candles15m
    );

    const relativeStrength =
      calculateRelativeStrength(
        candles15m,
        context.btcCandles15m ?? []
      );

    const longProximity = scoreProximity(
      entryPrice,
      zones.demand,
      atr
    );

    const shortProximity = scoreProximity(
      entryPrice,
      zones.supply,
      atr
    );

    const longReversal = detectReversalCandle(
      candles15m,
      zones.demand,
      'LONG'
    );

    const shortReversal = detectReversalCandle(
      candles15m,
      zones.supply,
      'SHORT'
    );

    const longTarget = getOpposingTarget(
      'LONG',
      entryPrice,
      zones.supply
    );

    const shortTarget = getOpposingTarget(
      'SHORT',
      entryPrice,
      zones.demand
    );

    const btcTrend =
      btcRegime?.trend ?? 'NEUTRAL';

    const longAligned =
      isLongAlignedWithBtc(btcTrend);

    const shortAligned =
      isShortAlignedWithBtc(btcTrend);

    const longIndependent =
      hasIndependentStructure(
        'LONG',
        structure1h,
        structure4h
      ) &&
      relativeStrength.score >= 62;

    const shortIndependent =
      hasIndependentStructure(
        'SHORT',
        structure1h,
        structure4h
      ) &&
      relativeStrength.score <= 38;

    const longAllowed =
      longAligned || longIndependent;

    const shortAllowed =
      shortAligned || shortIndependent;

    const longCandidate =
      longAllowed &&
      longProximity >= 35 &&
      longReversal.detected &&
      longTarget !== null;

    const shortCandidate =
      shortAllowed &&
      shortProximity >= 35 &&
      shortReversal.detected &&
      shortTarget !== null;

    if (!longCandidate && !shortCandidate) {
      let reason = 'no_valid_reversal';

      if (
        !longAllowed &&
        !shortAllowed
      ) {
        reason =
          'btc_conflict_without_independent_strength';
      } else if (
        longProximity < 35 &&
        shortProximity < 35
      ) {
        reason =
          'price_not_near_structure_boundary';
      } else if (
        !longReversal.detected &&
        !shortReversal.detected
      ) {
        reason = 'no_reversal_candle';
      } else if (
        longTarget === null &&
        shortTarget === null
      ) {
        reason = 'no_opposite_target';
      }

      return {
        rejected: true,
        reason,
        metrics: {
          longProximity,
          shortProximity,
          longReversal:
            longReversal.score,
          shortReversal:
            shortReversal.score,
          relativeStrength:
            relativeStrength.score,
          structure15m:
            structure15m.direction,
          structure1h:
            structure1h.direction,
          structure4h:
            structure4h.direction,
          btcTrend,
          longAligned,
          shortAligned,
          longIndependent,
          shortIndependent,
          longAllowed,
          shortAllowed
        }
      };
    }

    const signals = [];

    if (longCandidate) {
      const signal = buildSignal({
        contract,
        direction: 'LONG',
        entryPrice,
        atr,
        typicalRange,
        zone: zones.demand,
        oppositeZone: zones.supply,
        targetPrice: longTarget,
        proximityScore: longProximity,
        reversalScore: longReversal.score,
        relativeStrength,
        structure15m,
        structure1h,
        structure4h,
        compression,
        btcRegime
      });

      if (signal) signals.push(signal);
    }

    if (shortCandidate) {
      const signal = buildSignal({
        contract,
        direction: 'SHORT',
        entryPrice,
        atr,
        typicalRange,
        zone: zones.supply,
        oppositeZone: zones.demand,
        targetPrice: shortTarget,
        proximityScore: shortProximity,
        reversalScore: shortReversal.score,
        relativeStrength,
        structure15m,
        structure1h,
        structure4h,
        compression,
        btcRegime
      });

      if (signal) signals.push(signal);
    }

    if (!signals.length) {
      return {
        rejected: true,
        reason: 'risk_reward_or_quality_below_minimum',
        metrics: {
          longProximity,
          shortProximity,
          longReversal:
            longReversal.score,
          shortReversal:
            shortReversal.score,
          btcTrend,
          longAligned,
          shortAligned,
          longIndependent,
          shortIndependent
        }
      };
    }

    return {
      rejected: false,
      signal: signals.sort(
        (first, second) =>
          second.purityScore -
          first.purityScore
      )[0]
    };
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
      '💎 [SCANNER] Starting adaptive structural reversal scan'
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
      providedBtcRegime ??
      await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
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
      const batch = tickers.slice(
        index,
        index + CONCURRENT_WORKERS
      );

      await Promise.all(
        batch.map(async ticker => {
          const contract =
            ticker.contract ??
            ticker.symbol;

          if (!contract) return;

          try {
            const context =
              await this.fetchMultiTimeframeCandles(
                contract
              );

            if (
              !context['15m'] ||
              context['15m'].length < 32
            ) {
              return;
            }

            scannedCount++;

            const result =
              this.evaluateStructuralSetup(
                contract,
                context['15m'],
                btcRegime,
                {
                  ...context,
                  btcCandles15m
                }
              );

            if (result.rejected) {
              this.diagnostics.push({
                contract,
                ...result
              });
            } else if (
              result.signal
            ) {
              allDiscovered.push(
                result.signal
              );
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
          resolve =>
            setTimeout(resolve, 80)
        );
      }
    }

    const durationMs =
      Date.now() - startTime;

    const rejectionCounts = {};

    for (
      const diagnostic of this.diagnostics
    ) {
      const reason = diagnostic?.reason;

      if (!reason) continue;

      rejectionCounts[reason] =
        (rejectionCounts[reason] ?? 0) + 1;
    }

    const topRejections =
      Object.entries(rejectionCounts)
        .sort(
          (first, second) =>
            second[1] - first[1]
        )
        .slice(0, 10);

    console.log(
      '\n[SCANNER DIAGNOSTICS] Most common rejection reasons:'
    );

    if (!topRejections.length) {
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
      `[SCANNER] Raw qualified setups: ${allDiscovered.length}`
    );

    const rankedPicks =
      [...allDiscovered].sort(
        (first, second) =>
          second.purityScore -
          first.purityScore
      );

    const bestScore =
      rankedPicks[0]?.purityScore ?? 0;

    const relativeThreshold =
      bestScore * RELATIVE_SCORE_RATIO;

    const finalThreshold =
      Math.max(
        MIN_ABSOLUTE_SCORE,
        relativeThreshold
      );

    const filteredPicks =
      rankedPicks.filter(
        signal =>
          signal.purityScore >= finalThreshold
      );

    const uniquePicks = [];
    const seenSymbols = new Set();

    for (
      const signal of filteredPicks
    ) {
      const symbolKey =
        `${signal.symbol}_${signal.direction}`;

      if (seenSymbols.has(symbolKey)) {
        continue;
      }

      seenSymbols.add(symbolKey);
      uniquePicks.push(signal);

      if (
        uniquePicks.length >=
        MAX_FINAL_SIGNALS
      ) {
        break;
      }
    }

    console.log(
      `[SCANNER] Relative score threshold: ${relativeThreshold.toFixed(2)}`
    );
    console.log(
      `[SCANNER] Final score threshold: ${finalThreshold.toFixed(2)}`
    );
    console.log(
      `[SCANNER] Final published setups: ${uniquePicks.length}`
    );

    uniquePicks.forEach(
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

    if (!uniquePicks.length) {
      console.log(
        '[SCANNER] No structural reversal setup passed adaptive filters.'
      );
    }

    console.log(
      '======================================================\n'
    );

    return this.buildOmniResult(
      uniquePicks,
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
