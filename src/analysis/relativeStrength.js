/**
 * src/analysis/relativeStrength.js
 *
 * Relative-strength market leaders analyzer.
 *
 * This module does NOT use the absolute price trend of an asset.
 * An asset's direction is determined only by its relative strength
 * compared with BTC.
 *
 * Context timeframes:
 * - 1h
 * - 4h
 */

const TIMEFRAMES = Object.freeze(['1h', '4h']);

const DEFAULT_OPTIONS = Object.freeze({
  maxLeaders: 20,
  averageWindow: {
    '1h': 6,
    '4h': 6
  },
  accelerationWindow: {
    '1h': 3,
    '4h': 3
  },
  strengthStartLookback: {
    '1h': 24,
    '4h': 12
  },
  minimumHistory: {
    '1h': 8,
    '4h': 6
  }
});

function safeNumber(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : fallback;
}

function average(values) {
  if (
    !Array.isArray(values) ||
    values.length === 0
  ) {
    return 0;
  }

  const sum = values.reduce(
    (total, value) => total + value,
    0
  );

  return sum / values.length;
}

function clamp(value, minimum, maximum) {
  return Math.min(
    maximum,
    Math.max(minimum, value)
  );
}

function median(values) {
  if (
    !Array.isArray(values) ||
    values.length === 0
  ) {
    return 0;
  }

  const sorted = [...values].sort(
    (first, second) => first - second
  );

  const middle = Math.floor(
    sorted.length / 2
  );

  if (sorted.length % 2 === 0) {
    return (
      sorted[middle - 1] +
      sorted[middle]
    ) / 2;
  }

  return sorted[middle];
}

function normalizeCandles(candles) {
  if (!Array.isArray(candles)) {
    return [];
  }

  return candles
    .map(candle => {
      const rawTime = safeNumber(
        candle?.time ??
        candle?.timestamp ??
        candle?.t ??
        0
      );

      const time =
        rawTime > 0 && rawTime < 1e12
          ? rawTime * 1000
          : rawTime;

      return {
        time,
        open: safeNumber(
          candle?.open ??
          candle?.o
        ),
        high: safeNumber(
          candle?.high ??
          candle?.h
        ),
        low: safeNumber(
          candle?.low ??
          candle?.l
        ),
        close: safeNumber(
          candle?.close ??
          candle?.c
        ),
        volume: safeNumber(
          candle?.volume ??
          candle?.v
        )
      };
    })
    .filter(candle =>
      candle.time > 0 &&
      candle.close > 0
    )
    .sort(
      (first, second) =>
        first.time - second.time
    );
}

function getReturnBetweenCandles(
  candles,
  index,
  periods
) {
  if (
    !Array.isArray(candles) ||
    index < periods ||
    index >= candles.length
  ) {
    return null;
  }

  const current = candles[index];
  const previous =
    candles[index - periods];

  if (
    !current ||
    !previous ||
    !previous.close
  ) {
    return null;
  }

  return (
    (current.close - previous.close) /
    previous.close
  );
}

function getAdaptiveReturnScale(
  values
) {
  if (
    !Array.isArray(values) ||
    values.length < 3
  ) {
    return 0;
  }

  const medianAbsolute = median(
    values.map(
      value => Math.abs(value)
    )
  );

  const averageAbsolute = average(
    values.map(
      value => Math.abs(value)
    )
  );

  const scale = Math.max(
    medianAbsolute,
    averageAbsolute * 0.5
  );

  return Number.isFinite(scale) &&
    scale > 0
      ? scale
      : 0;
}

function getLinearSlope(values) {
  if (
    !Array.isArray(values) ||
    values.length < 2
  ) {
    return 0;
  }

  const count = values.length;
  const meanX = (count - 1) / 2;
  const meanY = average(values);

  let numerator = 0;
  let denominator = 0;

  for (
    let index = 0;
    index < count;
    index++
  ) {
    const deltaX = index - meanX;
    const deltaY = values[index] - meanY;

    numerator += deltaX * deltaY;
    denominator += deltaX * deltaX;
  }

  return denominator > 0
    ? numerator / denominator
    : 0;
}

function getNormalizedScore(
  value,
  scale
) {
  if (
    !Number.isFinite(value) ||
    !Number.isFinite(scale) ||
    scale <= 0
  ) {
    return 0;
  }

  return clamp(
    value / scale,
    -4,
    4
  ) / 4;
}

function calculateRelativeSeries(
  altCandles,
  btcCandles,
  timeframe,
  options
) {
  const alt = normalizeCandles(altCandles);
  const btc = normalizeCandles(btcCandles);

  const minimumHistory =
    options.minimumHistory[timeframe];

  if (
    alt.length < minimumHistory ||
    btc.length < minimumHistory
  ) {
    return null;
  }

  const btcTimeMap = new Map(
    btc.map(candle => [
      candle.time,
      candle
    ])
  );

  const rows = [];

  for (
    let index = 1;
    index < alt.length;
    index++
  ) {
    const altCandle = alt[index];
    const btcCandle = btcTimeMap.get(
      altCandle.time
    );

    if (!btcCandle) {
      continue;
    }

    const altReturn =
      getReturnBetweenCandles(
        alt,
        index,
        1
      );

    const btcIndex = btc.findIndex(
      candle =>
        candle.time === btcCandle.time
    );

    const btcReturn =
      getReturnBetweenCandles(
        btc,
        btcIndex,
        1
      );

    if (
      altReturn === null ||
      btcReturn === null
    ) {
      continue;
    }

    rows.push({
      time: altCandle.time,
      altReturn,
      btcReturn,
      relativeReturn:
        altReturn - btcReturn
    });
  }

  if (
    rows.length <
    minimumHistory - 1
  ) {
    return null;
  }

  const relativeValues = rows.map(
    row => row.relativeReturn
  );

  const averageWindow = Math.min(
    options.averageWindow[timeframe],
    rows.length
  );

  const accelerationWindow = Math.min(
    options.accelerationWindow[timeframe],
    rows.length - 1
  );

  const recentRows = rows.slice(
    -averageWindow
  );

  const averageRelativeStrength = average(
    recentRows.map(
      row => row.relativeReturn
    )
  );

  const slopeWindow = Math.min(
    Math.max(
      accelerationWindow + 1,
      4
    ),
    rows.length
  );

  const slopeValues = rows
    .slice(-slopeWindow)
    .map(
      row => row.relativeReturn
    );

  const slope =
    getLinearSlope(slopeValues);

  const priorSlopeValues = rows
    .slice(
      -(slopeWindow + accelerationWindow),
      -accelerationWindow
    )
    .map(
      row => row.relativeReturn
    );

  const priorSlope =
    getLinearSlope(
      priorSlopeValues
    );

  const acceleration =
    slope - priorSlope;

  const returnScale =
    getAdaptiveReturnScale(
      relativeValues.slice(
        -Math.min(
          relativeValues.length,
          24
        )
      )
    );

  const slopeScale =
    getAdaptiveReturnScale(
      slopeValues.map(
        value =>
          Math.abs(value - priorSlope)
      )
    );

  const currentRelativeStrength =
    rows[rows.length - 1]
      .relativeReturn;

  const normalizedStrength =
    getNormalizedScore(
      currentRelativeStrength,
      returnScale
    );

  const normalizedSlope =
    getNormalizedScore(
      slope,
      returnScale
    );

  const normalizedAcceleration =
    getNormalizedScore(
      acceleration,
      Math.max(
        slopeScale,
        returnScale * 0.25
      )
    );

  const strengthHistory =
    rows.slice(
      -options.strengthStartLookback[timeframe]
    );

  let startedAt = null;
  let durationCandles = 0;

  if (
    currentRelativeStrength !== 0
  ) {
    const direction = Math.sign(
      currentRelativeStrength
    );

    for (
      let index =
        strengthHistory.length - 1;
      index >= 0;
      index--
    ) {
      const row = strengthHistory[index];

      if (
        Math.sign(
          row.relativeReturn
        ) !== direction
      ) {
        break;
      }

      startedAt = row.time;
      durationCandles++;
    }
  }

  const direction =
    currentRelativeStrength > 0
      ? 'LONG'
      : currentRelativeStrength < 0
        ? 'SHORT'
        : 'NEUTRAL';

  const sameDirection = value =>
    direction === 'NEUTRAL'
      ? false
      : Math.sign(value) ===
        Math.sign(direction);

  const accelerating =
    sameDirection(normalizedSlope) &&
    sameDirection(normalizedAcceleration);

  const decelerating =
    sameDirection(normalizedSlope) &&
    !sameDirection(normalizedAcceleration);

  let state = 'STABLE';

  if (durationCandles <= 1) {
    state = 'EMERGING';
  } else if (accelerating) {
    state = 'ACCELERATING';
  } else if (decelerating) {
    state = 'DECELERATING';
  } else if (
    Math.abs(normalizedStrength) >= 0.5
  ) {
    state = 'SUSTAINED';
  } else {
    state = 'WEAK';
  }

  const strengthLabel =
    Math.abs(normalizedStrength) >= 0.65
      ? 'STRONG'
      : Math.abs(normalizedStrength) >= 0.3
        ? 'MODERATE'
        : 'WEAK';

  return {
    timeframe,
    direction,
    state,
    strengthLabel,
    currentRelativeStrength:
      Number(
        currentRelativeStrength.toFixed(8)
      ),
    averageRelativeStrength:
      Number(
        averageRelativeStrength.toFixed(8)
      ),
    slope: Number(
      slope.toFixed(8)
    ),
    acceleration: Number(
      acceleration.toFixed(8)
    ),
    normalizedStrength:
      Number(
        normalizedStrength.toFixed(4)
      ),
    normalizedSlope:
      Number(
        normalizedSlope.toFixed(4)
      ),
    normalizedAcceleration:
      Number(
        normalizedAcceleration.toFixed(4)
      ),
    startedAt: startedAt
      ? new Date(startedAt).toISOString()
      : null,
    durationCandles,
    relativeReturnScale:
      Number(
        returnScale.toFixed(8)
      ),
    history: rows.map(row => ({
      time: new Date(
        row.time
      ).toISOString(),
      altReturn: Number(
        row.altReturn.toFixed(8)
      ),
      btcReturn: Number(
        row.btcReturn.toFixed(8)
      ),
      relativeReturn: Number(
        row.relativeReturn.toFixed(8)
      )
    }))
  };
}

function calculateDirectionalScore(
  timeframeAnalysis,
  direction
) {
  if (
    !timeframeAnalysis ||
    timeframeAnalysis.direction !== direction
  ) {
    return 0;
  }

  const strength = Math.abs(
    timeframeAnalysis.normalizedStrength
  );

  const slope = Math.abs(
    timeframeAnalysis.normalizedSlope
  );

  const acceleration = Math.abs(
    timeframeAnalysis.normalizedAcceleration
  );

  const averageStrength =
    Math.abs(
      timeframeAnalysis
        .averageRelativeStrength
    ) /
    Math.max(
      timeframeAnalysis
        .relativeReturnScale,
      0.000001
    );

  const continuity = Math.min(
    timeframeAnalysis.durationCandles /
    6,
    1
  );

  return clamp(
    strength * 0.38 +
    averageStrength * 0.22 +
    slope * 0.15 +
    acceleration * 0.15 +
    continuity * 0.10,
    0,
    1
  );
}

function getOverallState(
  oneHour,
  fourHour
) {
  if (
    oneHour.direction === 'NEUTRAL' ||
    fourHour.direction === 'NEUTRAL'
  ) {
    return 'MIXED';
  }

  if (
    oneHour.direction !==
    fourHour.direction
  ) {
    return 'MIXED';
  }

  const accelerating =
    oneHour.state === 'ACCELERATING' ||
    fourHour.state === 'ACCELERATING';

  const emerging =
    oneHour.state === 'EMERGING' ||
    fourHour.state === 'EMERGING';

  const decelerating =
    oneHour.state === 'DECELERATING' &&
    fourHour.state === 'DECELERATING';

  if (accelerating) {
    return 'POWER_RISING';
  }

  if (emerging) {
    return 'EMERGING_POWER';
  }

  if (decelerating) {
    return 'LOSING_POWER';
  }

  if (
    oneHour.state === 'SUSTAINED' ||
    fourHour.state === 'SUSTAINED'
  ) {
    return 'SUSTAINED_POWER';
  }

  return 'STABLE_POWER';
}

function buildLeader(
  symbol,
  direction,
  oneHour,
  fourHour,
  matchQuality
) {
  const oneHourScore =
    calculateDirectionalScore(
      oneHour,
      direction
    );

  const fourHourScore =
    calculateDirectionalScore(
      fourHour,
      direction
    );

  const score =
    fourHourScore * 0.6 +
    oneHourScore * 0.4;

  const overallState =
    getOverallState(
      oneHour,
      fourHour
    );

  const startedCandidates = [
    oneHour.startedAt,
    fourHour.startedAt
  ].filter(Boolean);

  const startedAt =
    startedCandidates.length > 0
      ? startedCandidates.sort()[0]
      : null;

  return {
    symbol,
    direction,
    score: Number(
      (score * 100).toFixed(2)
    ),
    state: overallState,
    matchQuality,
    startedAt,
    durationCandles: Math.max(
      oneHour.durationCandles,
      fourHour.durationCandles
    ),
    timeframes: {
      '1h': oneHour,
      '4h': fourHour
    }
  };
}

function rankLeaders(
  leaders,
  direction,
  maxLeaders
) {
  return leaders
    .filter(
      leader =>
        leader.direction === direction
    )
    .sort(
      (first, second) => {
        if (
          second.score !== first.score
        ) {
          return second.score - first.score;
        }

        return (
          second.durationCandles -
          first.durationCandles
        );
      }
    )
    .slice(0, maxLeaders);
}

function getDominantDirection(
  oneHour,
  fourHour
) {
  if (
    oneHour.direction === fourHour.direction &&
    oneHour.direction !== 'NEUTRAL'
  ) {
    return {
      direction: oneHour.direction,
      quality: 'CONFIRMED'
    };
  }

  const oneHourMagnitude =
    Math.abs(
      oneHour.normalizedStrength
    );

  const fourHourMagnitude =
    Math.abs(
      fourHour.normalizedStrength
    );

  if (
    oneHourMagnitude >
    fourHourMagnitude
  ) {
    return {
      direction:
        oneHour.direction === 'NEUTRAL'
          ? fourHour.direction
          : oneHour.direction,
      quality: 'PARTIAL'
    };
  }

  return {
    direction:
      fourHour.direction === 'NEUTRAL'
        ? oneHour.direction
        : fourHour.direction,
    quality: 'PARTIAL'
  };
}

function getFallbackScore(
  oneHour,
  fourHour,
  direction
) {
  const directional = value =>
    value.direction === direction
      ? Math.abs(
          value.normalizedStrength
        )
      : 0;

  const averageDirectional = value =>
    value.direction === direction
      ? Math.abs(
          value.averageRelativeStrength
        ) /
        Math.max(
          value.relativeReturnScale,
          0.000001
        )
      : 0;

  const acceleration = value =>
    value.direction === direction
      ? Math.abs(
          value.normalizedAcceleration
        )
      : 0;

  const continuity = value =>
    value.direction === direction
      ? Math.min(
          value.durationCandles / 6,
          1
        )
      : 0;

  return clamp(
    (
      directional(oneHour) * 0.32 +
      directional(fourHour) * 0.28 +
      averageDirectional(oneHour) * 0.16 +
      averageDirectional(fourHour) * 0.14 +
      acceleration(oneHour) * 0.05 +
      acceleration(fourHour) * 0.05
    ) * 0.55 +
    (
      continuity(oneHour) * 0.04 +
      continuity(fourHour) * 0.04
    ),
    0,
    1
  );
}

function buildFallbackCandidates(
  analyzedAssets,
  direction,
  maxLeaders
) {
  return analyzedAssets
    .map(asset => {
      const dominant =
        getDominantDirection(
          asset.oneHour,
          asset.fourHour
        );

      const score =
        getFallbackScore(
          asset.oneHour,
          asset.fourHour,
          direction
        );

      return {
        symbol: asset.symbol,
        direction,
        score: Number(
          (score * 100).toFixed(2)
        ),
        state:
          asset.oneHour.direction ===
            asset.fourHour.direction
            ? 'SUSTAINED_POWER'
            : 'MIXED',
        matchQuality:
          dominant.quality,
        startedAt: null,
        durationCandles: Math.max(
          asset.oneHour.durationCandles,
          asset.fourHour.durationCandles
        ),
        timeframes: {
          '1h': asset.oneHour,
          '4h': asset.fourHour
        }
      };
    })
    .filter(candidate =>
      candidate.score > 0
    )
    .sort(
      (first, second) =>
        second.score - first.score
    )
    .slice(0, maxLeaders);
}

function mergeLeaders(
  confirmed,
  fallback,
  maxLeaders = 20
) {
  const merged = [
    ...confirmed.map(item => ({
      ...item,
      matchQuality:
        item.matchQuality ??
        'CONFIRMED'
    })),
    ...fallback
  ];

  const unique = [];
  const seen = new Set();

  for (const item of merged) {
    if (
      seen.has(item.symbol)
    ) {
      continue;
    }

    seen.add(item.symbol);
    unique.push(item);

    if (
      unique.length >=
      maxLeaders
    ) {
      break;
    }
  }

  return unique;
}

export function analyzeRelativeStrengthLeaders(
  input,
  options = {}
) {
  const mergedOptions = {
    ...DEFAULT_OPTIONS,
    ...options,
    averageWindow: {
      ...DEFAULT_OPTIONS.averageWindow,
      ...(options.averageWindow ?? {})
    },
    accelerationWindow: {
      ...DEFAULT_OPTIONS.accelerationWindow,
      ...(options.accelerationWindow ?? {})
    },
    strengthStartLookback: {
      ...DEFAULT_OPTIONS.strengthStartLookback,
      ...(options.strengthStartLookback ?? {})
    },
    minimumHistory: {
      ...DEFAULT_OPTIONS.minimumHistory,
      ...(options.minimumHistory ?? {})
    }
  };

  const btcCandles = {
    '1h': normalizeCandles(
      input?.btcCandles?.['1h']
    ),
    '4h': normalizeCandles(
      input?.btcCandles?.['4h']
    )
  };

  const assets = Array.isArray(
    input?.assets
  )
    ? input.assets
    : [];

  const analyzedAssets = [];
  const skipped = [];

  for (const asset of assets) {
    const symbol = asset?.symbol;

    if (!symbol) {
      skipped.push({
        symbol: null,
        reason: 'missing_symbol'
      });
      continue;
    }

    const oneHour =
      calculateRelativeSeries(
        asset?.candles?.['1h'],
        btcCandles['1h'],
        '1h',
        mergedOptions
      );

    const fourHour =
      calculateRelativeSeries(
        asset?.candles?.['4h'],
        btcCandles['4h'],
        '4h',
        mergedOptions
      );

    if (!oneHour || !fourHour) {
      skipped.push({
        symbol,
        reason: 'insufficient_history'
      });
      continue;
    }

    analyzedAssets.push({
      symbol,
      oneHour,
      fourHour
    });
  }

  const confirmedLong = analyzedAssets
    .filter(asset =>
      asset.oneHour.direction === 'LONG' &&
      asset.fourHour.direction === 'LONG'
    )
    .map(asset =>
      buildLeader(
        asset.symbol,
        'LONG',
        asset.oneHour,
        asset.fourHour,
        'CONFIRMED'
      )
    );

  const confirmedShort = analyzedAssets
    .filter(asset =>
      asset.oneHour.direction === 'SHORT' &&
      asset.fourHour.direction === 'SHORT'
    )
    .map(asset =>
      buildLeader(
        asset.symbol,
        'SHORT',
        asset.oneHour,
        asset.fourHour,
        'CONFIRMED'
      )
    );

  const rankedConfirmedLong =
    rankLeaders(
      confirmedLong,
      'LONG',
      mergedOptions.maxLeaders
    );

  const rankedConfirmedShort =
    rankLeaders(
      confirmedShort,
      'SHORT',
      mergedOptions.maxLeaders
    );

  const fallbackLong =
    buildFallbackCandidates(
      analyzedAssets,
      'LONG',
      mergedOptions.maxLeaders
    );

  const fallbackShort =
    buildFallbackCandidates(
      analyzedAssets,
      'SHORT',
      mergedOptions.maxLeaders
    );

  const longLeaders =
    mergeLeaders(
      rankedConfirmedLong,
      fallbackLong,
      mergedOptions.maxLeaders
    );

  const shortLeaders =
    mergeLeaders(
      rankedConfirmedShort,
      fallbackShort,
      mergedOptions.maxLeaders
    );

  return {
    generatedAt:
      new Date().toISOString(),
    timeframes: TIMEFRAMES,
    methodology: {
      description:
        'Direction is determined only by relative strength versus BTC. Absolute asset trend is never used.',
      averageWindows:
        mergedOptions.averageWindow,
      accelerationWindows:
        mergedOptions.accelerationWindow,
      maximumLeaders:
        mergedOptions.maxLeaders
    },
    btc: {
      candleCounts: {
        '1h': btcCandles['1h'].length,
        '4h': btcCandles['4h'].length
      },
      latestTimes: {
        '1h':
          btcCandles['1h']
            .at(-1)?.time
            ? new Date(
                btcCandles['1h']
                  .at(-1).time
              ).toISOString()
            : null,
        '4h':
          btcCandles['4h']
            .at(-1)?.time
            ? new Date(
                btcCandles['4h']
                  .at(-1).time
              ).toISOString()
            : null
      }
    },
    summary: {
      analyzed: analyzedAssets.length,
      skipped: skipped.length,
      longLeaders:
        longLeaders.length,
      shortLeaders:
        shortLeaders.length
    },
    longLeaders,
    shortLeaders,
    skipped
  };
}

export function createSampleRelativeStrengthInput() {
  const makeCandles = (
    count,
    startTime,
    baseReturn,
    returnStep
  ) => {
    const candles = [];
    let price = 100;

    for (
      let index = 0;
      index < count;
      index++
    ) {
      price *= 1 + baseReturn + returnStep;

      candles.push({
        time:
          startTime +
          index * 60 * 60 * 1000,
        open: price,
        high: price * 1.006,
        low: price * 0.994,
        close: price,
        volume: 1000
      });
    }

    return candles;
  };

  const start =
    Date.now() -
    30 * 60 * 60 * 1000;

  return {
    btcCandles: {
      '1h': makeCandles(
        30,
        start,
        0.001,
        0
      ),
      '4h': makeCandles(
        30,
        start,
        0.001,
        0
      )
    },
    assets: [
      {
        symbol: 'STRONG_LONG_USDT',
        candles: {
          '1h': makeCandles(
            30,
            start,
            0.002,
            0.0002
          ),
          '4h': makeCandles(
            30,
            start,
            0.002,
            0.0002
          )
        }
      },
      {
        symbol: 'STRONG_SHORT_USDT',
        candles: {
          '1h': makeCandles(
            30,
            start,
            -0.002,
            -0.0002
          ),
          '4h': makeCandles(
            30,
            start,
            -0.002,
            -0.0002
          )
        }
      }
    ]
  };
}

export { TIMEFRAMES };
