import {
  requestGate,
  normalizeCandle,
  requireArray,
  number,
  positive,
  round,
  mapPool,
} from '../services/gate.js';

export const STRATEGY_VERSION = 'gate-1h5m-breakout-v1';

export const CONFIG = Object.freeze({
  MODE: 'BREAKOUT',

  ENABLE_LONG: true,
  ENABLE_SHORT: true,

  MIN_QUOTE_VOLUME_24H: 1500000,
  SCAN_LIMIT: 0,

  // برای سازگاری با فایل index.js؛ اسکنر در عمل
  // خروجی خود را به ۱، ۳ یا ۵۰ مورد محدود نمی‌کند.
  TOP_COUNT: Number.MAX_SAFE_INTEGER,

  CONCURRENCY: 4,

  LOOKBACK_HOURS: 24,
  VOLUME_BASE_5M: 20,
  MIN_VOLUME_RATIO_5M: 1.5,

  MAX_BREAK_DISTANCE_ATR: 0.5,
  STOP_BUFFER_ATR: 0.25,

  ENTRY_BAND_ATR: 0.05,
  MAX_ENTRY_BAND_PCT: 0.05,

  MAX_STOP_PCT: 6,
  ENTRY_VALID_MINUTES: 5,

  FEE_RATE_PER_SIDE: 0.0006,
  SLIPPAGE_RATE_PER_SIDE: 0.0003,

  MAX_SCAN_AGE_SECONDS: 240,
  MAX_QUOTE_AGE_SECONDS: 60,
});

const HOUR = 3600;
const FIVE_MINUTES = 300;

const iso = seconds =>
  new Date(seconds * 1000).toISOString();

function expectedLast(asOf, seconds) {
  return Math.floor(asOf / seconds) * seconds - seconds;
}

function mean(values) {
  if (!values.length) return null;

  return values.reduce(
    (sum, value) => sum + value,
    0
  ) / values.length;
}

function median(values) {
  if (!values.length) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * کندل‌های بسته‌شده را برمی‌گرداند.
 * داده نامعتبر یا نسخه‌های متناقض یک کندل،
 * بی‌صدا به عنوان داده معتبر پذیرفته نمی‌شوند.
 */
function cleanCandles(raw, seconds, asOf) {
  const rows = requireArray(raw, 'candlesticks');
  const byTime = new Map();

  for (const row of rows) {
    const time = number(row?.t);

    if (
      time == null ||
      !Number.isInteger(time) ||
      time % seconds !== 0
    ) {
      throw new Error('INVALID_CANDLE_TIME');
    }

    // کندل جاری برای محاسبه کندل بسته استفاده نمی‌شود.
    if (time + seconds > asOf) continue;

    const candle = normalizeCandle(row);

    if (!candle) {
      throw new Error('INVALID_CANDLE_DATA');
    }

    const signature = JSON.stringify([
      candle.open,
      candle.high,
      candle.low,
      candle.close,
      candle.volumeContracts,
      candle.quoteTurnover,
    ]);

    const previous = byTime.get(time);

    if (
      previous &&
      previous.signature !== signature
    ) {
      throw new Error('CONFLICTING_CANDLES');
    }

    if (!previous) {
      byTime.set(time, { candle, signature });
    }
  }

  return [...byTime.values()]
    .map(item => item.candle)
    .sort((a, b) => a.time - b.time);
}

function continuous(
  candles,
  count,
  seconds,
  expectedTime
) {
  if (candles.length < count) return false;

  const recent = candles.slice(-count);

  if (recent.at(-1).time !== expectedTime) {
    return false;
  }

  for (let i = 1; i < recent.length; i++) {
    if (
      recent[i].time - recent[i - 1].time !== seconds
    ) {
      return false;
    }
  }

  return true;
}

/**
 * فقط کندل‌های یک‌ساعته‌ای که قبل از cutoff
 * بسته شده‌اند در مرجع استفاده می‌شوند.
 */
function referenceAt(hourly, cutoff) {
  const prior = hourly.filter(
    candle => candle.time + HOUR <= cutoff
  );

  const expected = expectedLast(cutoff, HOUR);

  if (!continuous(prior, 25, HOUR, expected)) {
    return null;
  }

  const last25 = prior.slice(-25);
  const last24 = last25.slice(-24);

  const high = Math.max(
    ...last24.map(candle => candle.high)
  );

  const low = Math.min(
    ...last24.map(candle => candle.low)
  );

  const ranges = [];

  for (
    let i = last25.length - 14;
    i < last25.length;
    i++
  ) {
    const current = last25[i];
    const previous = last25[i - 1];

    ranges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  // میانگین ساده ۱۴ True Range.
  const atr = mean(ranges);

  if (
    !positive(high) ||
    !positive(low) ||
    !positive(atr)
  ) {
    return null;
  }

  return {
    high,
    low,
    atr,
    endTime: last24.at(-1).time + HOUR,
  };
}

function volumeRatio5m(candles) {
  if (candles.length < 21) return null;

  const previous20 = candles.slice(-21, -1);
  const last = candles.at(-1);

  const values = previous20.map(
    candle => candle.volumeContracts
  );

  if (
    values.some(
      value => !Number.isFinite(value) || value < 0
    ) ||
    !Number.isFinite(last.volumeContracts) ||
    last.volumeContracts < 0
  ) {
    return null;
  }

  const base = median(values);

  if (!positive(base)) return null;

  return last.volumeContracts / base;
}

function percentChange(oldPrice, newPrice) {
  if (!positive(oldPrice) || !positive(newPrice)) {
    return null;
  }

  return ((newPrice / oldPrice) - 1) * 100;
}

function sixHourChange(hourly, asOf) {
  if (
    !continuous(
      hourly,
      7,
      HOUR,
      expectedLast(asOf, HOUR)
    )
  ) {
    return null;
  }

  const recent = hourly.slice(-7);

  return percentChange(
    recent[0].close,
    recent.at(-1).close
  );
}

function btcSnapshot(hourly, asOf) {
  if (
    !continuous(
      hourly,
      7,
      HOUR,
      expectedLast(asOf, HOUR)
    )
  ) {
    return null;
  }

  const recent = hourly.slice(-7);
  const last = recent.at(-1);

  const change1h = percentChange(
    recent.at(-2).close,
    last.close
  );

  const change6h = percentChange(
    recent[0].close,
    last.close
  );

  if (
    !Number.isFinite(change1h) ||
    !Number.isFinite(change6h)
  ) {
    return null;
  }

  // این دسته‌بندی صرفاً توصیف تغییر شش‌ساعته است،
  // نه پیش‌بینی جهت بعدی بیت‌کوین.
  let regime = 'NEUTRAL';

  if (change6h > 0.3) regime = 'BULLISH';
  if (change6h < -0.3) regime = 'BEARISH';

  const regimeFa = {
    BULLISH: 'افزایش در شش ساعت بسته‌شده',
    BEARISH: 'کاهش در شش ساعت بسته‌شده',
    NEUTRAL: 'تغییر محدود در شش ساعت بسته‌شده',
  }[regime];

  return {
    regime,
    regimeFa,
    change1hPct: round(change1h, 2),
    change6hPct: round(change6h, 2),
    lastClosedHourEndUtc: iso(last.time + HOUR),

    rsi4h: null,
    rsi15m: null,
    adx4h: null,

    nextMoveForecast:
      'جهت بعدی BTC از این داده‌ها قابل تضمین نیست.',
  };
}

function isBeyond(side, price, level) {
  return side === 'LONG'
    ? price > level
    : price < level;
}

function breakoutDistance(side, price, level) {
  return side === 'LONG'
    ? price - level
    : level - price;
}

function validDistance(side, price, level, atr) {
  const distance = breakoutDistance(
    side,
    price,
    level
  );

  return (
    distance > 0 &&
    distance <= CONFIG.MAX_BREAK_DISTANCE_ATR * atr
  );
}

function findBreakout(
  side,
  price,
  previous5m,
  last5m,
  ratio,
  confirmedReference,
  currentReference
) {
  const confirmedLevel = side === 'LONG'
    ? confirmedReference.high
    : confirmedReference.low;

  const lastClosedBeyond = isBeyond(
    side,
    last5m.close,
    confirmedLevel
  );

  const previousClosedBeyond = isBeyond(
    side,
    previous5m.close,
    confirmedLevel
  );

  const directionalCandle = side === 'LONG'
    ? last5m.close > last5m.open
    : last5m.close < last5m.open;

  const confirmed =
    lastClosedBeyond &&
    !previousClosedBeyond &&
    directionalCandle &&
    ratio != null &&
    ratio >= CONFIG.MIN_VOLUME_RATIO_5M &&
    validDistance(
      side,
      price,
      confirmedLevel,
      confirmedReference.atr
    );

  if (confirmed) {
    return {
      stage: 'CONFIRMED_5M',
      level: confirmedLevel,
      reference: confirmedReference,
      triggerTime: last5m.time,
      triggerVolumeRatio: ratio,
    };
  }

  const currentLevel = side === 'LONG'
    ? currentReference.high
    : currentReference.low;

  const early =
    !isBeyond(
      side,
      last5m.close,
      currentLevel
    ) &&
    validDistance(
      side,
      price,
      currentLevel,
      currentReference.atr
    );

  if (early) {
    return {
      stage: 'EARLY_UNCONFIRMED',
      level: currentLevel,
      reference: currentReference,
      triggerTime: last5m.time + FIVE_MINUTES,

      // حجم کندل جاری در این نسخه تأیید نمی‌شود.
      triggerVolumeRatio: null,
    };
  }

  return null;
}

function spreadPct(ticker) {
  const bid = number(ticker?.highest_bid);
  const ask = number(ticker?.lowest_ask);

  if (
    !positive(bid) ||
    !positive(ask) ||
    ask < bid
  ) {
    return null;
  }

  return ((ask - bid) / ((ask + bid) / 2)) * 100;
}

function riskReward(side, entry, stop, target) {
  const cost =
    CONFIG.FEE_RATE_PER_SIDE +
    CONFIG.SLIPPAGE_RATE_PER_SIDE;

  const priceRisk = side === 'LONG'
    ? entry - stop
    : stop - entry;

  const priceReward = side === 'LONG'
    ? target - entry
    : entry - target;

  const totalRisk =
    priceRisk + (entry + stop) * cost;

  const netReward =
    priceReward - (entry + target) * cost;

  return totalRisk > 0
    ? netReward / totalRisk
    : null;
}

function buildCandidate(
  market,
  side,
  breakout,
  price,
  freshTicker,
  checkedAt,
  btc
) {
  const long = side === 'LONG';
  const atr = breakout.reference.atr;
  const level = breakout.level;

  const width = Math.min(
    atr * CONFIG.ENTRY_BAND_ATR,
    price * CONFIG.MAX_ENTRY_BAND_PCT / 100
  );

  const entryLow = price - width;
  const entryHigh = price + width;

  // لبه محافظه‌کارانه برای محاسبه فرضی.
  const entry = long ? entryHigh : entryLow;

  const stop = long
    ? level - atr * CONFIG.STOP_BUFFER_ATR
    : level + atr * CONFIG.STOP_BUFFER_ATR;

  const invalidStop = long
    ? stop >= entryLow
    : stop <= entryHigh;

  if (
    !positive(entryLow) ||
    !positive(entryHigh) ||
    !positive(stop) ||
    invalidStop
  ) {
    return null;
  }

  const risk = Math.abs(entry - stop);

  if (
    !positive(risk) ||
    risk / entry * 100 > CONFIG.MAX_STOP_PCT
  ) {
    return null;
  }

  const direction = long ? 1 : -1;

  const prices = [1, 2, 3].map(
    multiplier => entry + direction * risk * multiplier
  );

  if (!prices.every(positive)) {
    return null;
  }

  const targets = prices.map((target, index) => {
    const gain = long
      ? target - entry
      : entry - target;

    return {
      level: index + 1,
      price: target,
      zoneLow: target,
      zoneHigh: target,

      // این اهداف پیوت تاریخی نیستند.
      source: 'HYPOTHETICAL_R_MULTIPLE',
      timeframes: [],
      touches: null,

      pct: round(gain / entry * 100, 2),
      rrNet: round(
        riskReward(side, entry, stop, target),
        2
      ),
    };
  });

  const rr1 = riskReward(
    side,
    entry,
    stop,
    targets[0].price
  );

  const rr2 = riskReward(
    side,
    entry,
    stop,
    targets[1].price
  );

  // اگر با فرض هزینه انتخاب‌شده، هدف اول حتی
  // هزینه تخمینی را پوشش نمی‌دهد، رد می‌شود.
  if (!Number.isFinite(rr1) || rr1 <= 0) {
    return null;
  }

  const confirmed =
    breakout.stage === 'CONFIRMED_5M';

  const stageText = confirmed
    ? 'شکست با کندل پنج‌دقیقه‌ای بسته‌شده'
    : 'شکست احتمالی؛ کندل جاری تأیید نشده';

  const items = [
    {
      id: 1,
      passed: true,
      label: 'عبور قیمت مشاهده شده است',
    },
    {
      id: 2,
      passed: true,
      label: 'قیمت در فاصله تعیین‌شده از سطح است',
    },
    {
      id: 3,
      passed: confirmed,
      label: confirmed
        ? 'کندل پنج‌دقیقه‌ای بسته شده است'
        : 'تأیید کندل پنج‌دقیقه‌ای هنوز موجود نیست',
    },
    {
      id: 4,
      passed: confirmed,
      label: confirmed
        ? 'حجم کندل شکست طبق قانون اولیه تأیید شد'
        : 'حجم کندل جاری هنوز تأیید نشده است',
    },
    {
      id: 5,
      passed: true,
      label: 'داده کندل‌های اخیر BTC موجود است',
    },
  ];

  const passedCount = items.filter(
    item => item.passed
  ).length;

  const checklist = {
    passedCount,
    totalCount: items.length,

    // درصد احتمال موفقیت محاسبه نشده است.
    matchPct: 'نامشخص',

    badgeLabel: stageText,
    verdictTitle:
      stageText + '؛ احتمال سود نامشخص است.',

    items,
  };

  const coinChange6h = market.coinChange6hPct;

  const relativeToBtc =
    Number.isFinite(coinChange6h)
      ? round(
          coinChange6h - btc.change6hPct,
          2
        )
      : null;

  const riskNote =
    'هشدار و سطوح فرضی‌اند؛ سفارش اجرا نمی‌شود. ' +
    'قیمت و حد ضرر حساب واقعی را در صرافی بررسی کنید.';

  return {
    symbol: market.symbol,
    contract: market.symbol,
    side,

    setup: 'BREAKOUT_1H_5M',
    stage: breakout.stage,
    strategyVersion: STRATEGY_VERSION,

    status: side + '_ENTRY',
    statusLabel: side + ' | ' + stageText,

    isIntrabar: !confirmed,

    price,
    lastCheckedPrice: price,
    priceCheckedAt: checkedAt,

    // زمان خود قیمت در پاسخ صرافی تأیید نشده است.
    quoteSourceTime: null,

    entryLow,
    entryHigh,
    referenceEntry: entry,

    entry: {
      low: entryLow,
      high: entryHigh,
      price,
    },

    stopLoss: stop,
    stopLossPct: round(-risk / entry * 100, 2),

    tp1: targets[0].price,
    tp2: targets[1].price,
    tp3: targets[2].price,

    tp1Pct: targets[0].pct,
    tp2Pct: targets[1].pct,
    tp3Pct: targets[2].pct,

    takeProfits: targets,
    targetCount: targets.length,

    riskRewardToTp1: round(rr1, 2),
    riskRewardToTp2: round(rr2, 2),
    rr: round(rr2, 2),

    breakoutLevel: level,
    atr1h: atr,

    volumeRatio5m:
      breakout.triggerVolumeRatio,

    spreadPct: (() => {
      const value = spreadPct(freshTicker);
      return value == null
        ? null
        : round(value, 3);
    })(),

    coinChange6hPct: Number.isFinite(coinChange6h)
      ? round(coinChange6h, 2)
      : null,

    relativeToBtc6hPct: relativeToBtc,

    quoteVolume24h:
      number(freshTicker?.volume_24h_quote) ??
      market.quoteVolume24h,

    change24h:
      number(freshTicker?.change_percentage),

    triggerCandleTime: iso(breakout.triggerTime),
    referenceEndUtc: iso(breakout.reference.endTime),
    analyzedAt: checkedAt,

    validUntil: new Date(
      Date.parse(checkedAt) +
      CONFIG.ENTRY_VALID_MINUTES * 60 * 1000
    ).toISOString(),

    reasons: [
      stageText,
      'مقایسه با سقف/کف ۲۴ کندل یک‌ساعته قبلی',
      confirmed
        ? 'حجم کندل شکست: ' +
          round(breakout.triggerVolumeRatio, 2) +
          ' برابر میانه ۲۰ کندل قبلی'
        : 'حجم کندل جاری تأیید نشده است',
    ],

    riskNote,

    // امتیاز پیش‌بینی یا احتمال موفقیت نداریم.
    score: 0,
    rankScore: 0,
    grade: 'UNRATED',

    entryChecklist: checklist,

    liveInsight: {
      confidencePct: 'نامشخص',
      movePhase: stageText,
      manipulationStatus:
        'علت حرکت یا نیت معامله‌گران از این داده مشخص نیست.',
      entryInstruction:
        'هشدار فرضی است؛ قیمت فعلی و ریسک را دوباره بررسی کنید.',
      targetProjection:
        'اهداف ۱، ۲ و ۳ برابر ریسک فرضی‌اند و پیوت تاریخی نیستند.',
    },

    historyBehavior: {
      resiliencePct: 'نامشخص',
      beta: 'نامشخص',
      whenBtcNeutral:
        'تفاوت بازده شش‌ساعته ارز و BTC: ' +
        (relativeToBtc == null
          ? 'نامشخص'
          : relativeToBtc + ' واحد درصد'),
    },

    btcIntel: btc,

    dataQuality: {
      btcAvailable: true,
      volume5mAvailable: confirmed,
      quoteSourceTimeAvailable: false,
      recent3mComplete: false,
    },

    recent3m: {
      available: false,
      sampleComplete: false,
    },

    volume: {
      recent3m: {
        available: false,
        sampleComplete: false,
      },
    },

    tradesObserved: 0,
    fundingRate: null,
    isSqueezeFuel: null,

    costAssumptions: {
      feeRatePerSide: CONFIG.FEE_RATE_PER_SIDE,
      slippageRatePerSide: CONFIG.SLIPPAGE_RATE_PER_SIDE,
      fundingIncludedInRR: false,
      spreadIncludedInRR: false,
    },
  };
}

/*
 * توابع زیر برای سازگاری با ردیاب فعلی حفظ شده‌اند.
 * خود اسکنر شکست از این اندیکاتورها برای تأیید استفاده نمی‌کند.
 */

function ema(values, period) {
  if (!values.length) return [];

  const alpha = 2 / (period + 1);
  let previous = values[0];

  return values.map((value, index) => {
    previous = index === 0
      ? value
      : alpha * value + (1 - alpha) * previous;

    return previous;
  });
}

function wilder(values, period = 14) {
  const output = new Array(values.length).fill(null);

  let previous = null;
  let seed = [];

  values.forEach((value, index) => {
    if (!Number.isFinite(value)) {
      previous = null;
      seed = [];
      return;
    }

    if (previous == null) {
      seed.push(value);

      if (seed.length === period) {
        previous = mean(seed);
        output[index] = previous;
      }

      return;
    }

    previous =
      (previous * (period - 1) + value) / period;

    output[index] = previous;
  });

  return output;
}

function rsi(closes, period = 14) {
  const output = new Array(closes.length).fill(null);

  if (closes.length <= period) return output;

  let gain = 0;
  let loss = 0;

  for (let i = 1; i <= period; i++) {
    const delta = closes[i] - closes[i - 1];
    gain += Math.max(delta, 0);
    loss += Math.max(-delta, 0);
  }

  gain /= period;
  loss /= period;

  const value = () => {
    if (gain === 0 && loss === 0) return 50;
    if (loss === 0) return 100;
    return 100 - 100 / (1 + gain / loss);
  };

  output[period] = value();

  for (let i = period + 1; i < closes.length; i++) {
    const delta = closes[i] - closes[i - 1];

    gain =
      (gain * (period - 1) + Math.max(delta, 0)) /
      period;

    loss =
      (loss * (period - 1) + Math.max(-delta, 0)) /
      period;

    output[i] = value();
  }

  return output;
}

export function indicators(candles) {
  if (!candles.length) return [];

  const closes = candles.map(c => c.close);

  const e9 = ema(closes, 9);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const e200 = ema(closes, 200);

  const e12 = ema(closes, 12);
  const e26 = ema(closes, 26);

  const macd = closes.map(
    (_, index) => e12[index] - e26[index]
  );

  const macdSignal = ema(macd, 9);
  const rsiValues = rsi(closes);

  const trueRanges = [];
  const plusMoves = [];
  const minusMoves = [];

  candles.forEach((candle, index) => {
    const previous = candles[index - 1];

    trueRanges.push(
      previous
        ? Math.max(
            candle.high - candle.low,
            Math.abs(candle.high - previous.close),
            Math.abs(candle.low - previous.close)
          )
        : candle.high - candle.low
    );

    const up = previous
      ? candle.high - previous.high
      : 0;

    const down = previous
      ? previous.low - candle.low
      : 0;

    plusMoves.push(
      up > down && up > 0 ? up : 0
    );

    minusMoves.push(
      down > up && down > 0 ? down : 0
    );
  });

  const atrValues = wilder(trueRanges);
  const plusSmoothed = wilder(plusMoves);
  const minusSmoothed = wilder(minusMoves);

  const plusDI = atrValues.map((atr, index) =>
    positive(atr) &&
    Number.isFinite(plusSmoothed[index])
      ? 100 * plusSmoothed[index] / atr
      : null
  );

  const minusDI = atrValues.map((atr, index) =>
    positive(atr) &&
    Number.isFinite(minusSmoothed[index])
      ? 100 * minusSmoothed[index] / atr
      : null
  );

  const dx = atrValues.map((_, index) => {
    const plus = plusDI[index];
    const minus = minusDI[index];

    if (
      !Number.isFinite(plus) ||
      !Number.isFinite(minus)
    ) {
      return null;
    }

    const total = plus + minus;

    return total > 0
      ? 100 * Math.abs(plus - minus) / total
      : 0;
  });

  const adxValues = wilder(dx);

  return candles.map((candle, index) => {
    const previous20 = candles.slice(
      Math.max(0, index - 20),
      index
    );

    const quoteAvailable =
      Number.isFinite(candle.quoteTurnover) &&
      candle.quoteTurnover >= 0 &&
      previous20.every(item =>
        Number.isFinite(item.quoteTurnover) &&
        item.quoteTurnover >= 0
      );

    const previousVolumes = previous20.map(item =>
      quoteAvailable
        ? item.quoteTurnover
        : item.volumeContracts
    );

    const validVolumes =
      previousVolumes.length === 20 &&
      previousVolumes.every(value =>
        Number.isFinite(value) && value >= 0
      );

    const baseline = validVolumes
      ? mean(previousVolumes)
      : null;

    const volume = quoteAvailable
      ? candle.quoteTurnover
      : candle.volumeContracts;

    const volumeRatio =
      positive(baseline) &&
      Number.isFinite(volume) &&
      volume >= 0
        ? volume / baseline
        : null;

    return {
      ...candle,

      ema9: e9[index],
      ema20: e20[index],
      ema50: e50[index],
      ema200: e200[index],

      rsi: rsiValues[index],
      macdHist: macd[index] - macdSignal[index],

      atr: atrValues[index],
      adx: adxValues[index],
      plusDI: plusDI[index],
      minusDI: minusDI[index],

      volumeRatio,
    };
  });
}

export function extractDevelopingCandle(
  rawRows,
  closedList,
  intervalSeconds,
  asOf
) {
  if (
    !Array.isArray(rawRows) ||
    !closedList?.length ||
    !Number.isFinite(asOf)
  ) {
    return null;
  }

  const expected =
    Math.floor(asOf / intervalSeconds) *
    intervalSeconds;

  const matches = rawRows
    .map(row => normalizeCandle(row))
    .filter(candle => candle?.time === expected);

  if (matches.length !== 1) return null;

  return {
    ...matches[0],
    isLiveCandle: true,
    elapsedSeconds: Math.floor(asOf - expected),
    progressPct: Math.floor(
      (asOf - expected) / intervalSeconds * 100
    ),
  };
}

export async function analyzeBtcDeep(asOf) {
  try {
    const [raw4h, raw15m] = await Promise.all([
      requestGate('candlesticks', {
        contract: 'BTC_USDT',
        interval: '4h',
        limit: 100,
      }),

      requestGate('candlesticks', {
        contract: 'BTC_USDT',
        interval: '15m',
        limit: 70,
      }),
    ]);

    const c4raw = cleanCandles(raw4h, 14400, asOf);
    const c15raw = cleanCandles(raw15m, 900, asOf);

    if (
      !continuous(
        c4raw,
        55,
        14400,
        expectedLast(asOf, 14400)
      ) ||
      !continuous(
        c15raw,
        30,
        900,
        expectedLast(asOf, 900)
      )
    ) {
      throw new Error('BTC_DATA_INCOMPLETE');
    }

    const c4 = indicators(c4raw);
    const c15 = indicators(c15raw);

    const last4 = c4.at(-1);
    const last15 = c15.at(-1);

    let regime = 'NEUTRAL';

    if (
      last4.close > last4.ema50 &&
      last4.ema20 > last4.ema50
    ) {
      regime = 'BULLISH';
    } else if (
      last4.close < last4.ema50 &&
      last4.ema20 < last4.ema50
    ) {
      regime = 'BEARISH';
    }

    const names = {
      BULLISH: 'صعودی بر اساس کندل بسته ۴ ساعته',
      BEARISH: 'نزولی بر اساس کندل بسته ۴ ساعته',
      NEUTRAL: 'خنثی بر اساس معیار EMA',
    };

    return {
      regime,
      regimeFa: names[regime],
      rsi4h: round(last4.rsi, 1),
      rsi15m: round(last15.rsi, 1),
      adx4h: round(last4.adx, 1),

      nextMoveForecast:
        'حرکت بعدی BTC قابل پیش‌بینی قطعی نیست.',

      c4,
      c15,
    };
  } catch (error) {
    console.error('[BTC TRACKER]', error.message);

    return {
      regime: 'UNKNOWN',
      regimeFa: 'نامشخص',
      nextMoveForecast: 'داده کافی نیست.',
      c4: [],
      c15: [],
    };
  }
}

export function formatInitialAiReport(candidate) {
  return [
    'نوع هشدار: ' + candidate.statusLabel,
    'احتمال موفقیت: محاسبه نشده',
    'اهداف و حد ضرر: فرضی؛ سفارش ثبت نمی‌شود.',
  ].join('\n');
}

async function loadMarket(market, asOf) {
  const [rawHourly, raw5m] = await Promise.all([
    requestGate('candlesticks', {
      contract: market.symbol,
      interval: '1h',
      limit: 35,
    }),

    requestGate('candlesticks', {
      contract: market.symbol,
      interval: '5m',
      limit: 25,
    }),
  ]);

  const hourly = cleanCandles(
    rawHourly,
    HOUR,
    asOf
  );

  const candles5m = cleanCandles(
    raw5m,
    FIVE_MINUTES,
    asOf
  );

  if (
    !continuous(
      hourly,
      25,
      HOUR,
      expectedLast(asOf, HOUR)
    )
  ) {
    return {
      symbol: market.symbol,
      errorCode: 'INCOMPLETE_1H',
    };
  }

  if (
    !continuous(
      candles5m,
      21,
      FIVE_MINUTES,
      expectedLast(asOf, FIVE_MINUTES)
    )
  ) {
    return {
      symbol: market.symbol,
      errorCode: 'INCOMPLETE_5M',
    };
  }

  const last5m = candles5m.at(-1);
  const previous5m = candles5m.at(-2);

  const confirmedReference = referenceAt(
    hourly,
    last5m.time
  );

  const currentReference = referenceAt(
    hourly,
    last5m.time + FIVE_MINUTES
  );

  if (!confirmedReference || !currentReference) {
    return {
      symbol: market.symbol,
      errorCode: 'INCOMPLETE_REFERENCE',
    };
  }

  return {
    symbol: market.symbol,
    quoteVolume24h: market.quoteVolume24h,

    last5m,
    previous5m,
    volumeRatio: volumeRatio5m(candles5m),

    confirmedReference,
    currentReference,

    coinChange6hPct: sixHourChange(
      hourly,
      asOf
    ),
  };
}

async function scanGateMarketsOnce() {
  const startedAt = Date.now();

  const [contractsRaw, tickersRaw, btcRaw] =
    await Promise.all([
      requestGate('contracts'),
      requestGate('tickers'),

      requestGate('candlesticks', {
        contract: 'BTC_USDT',
        interval: '1h',
        limit: 12,
      }),
    ]);

  const asOf = Date.now() / 1000;

  const contracts = requireArray(
    contractsRaw,
    'contracts'
  );

  const tickers = requireArray(
    tickersRaw,
    'tickers'
  );

  const tickerMap = new Map(
    tickers.map(ticker => [
      ticker.contract,
      ticker,
    ])
  );

  const btcHourly = cleanCandles(
    btcRaw,
    HOUR,
    asOf
  );

  const btc = btcSnapshot(
    btcHourly,
    asOf
  );

  if (!btc) {
    throw new Error(
      'BTC_DATA_INCOMPLETE: no signals issued'
    );
  }

export async function scanGateMarkets() {
  const first = await scanGateMarketsOnce();

  const fiveMinuteAge =
    first?.stats?.fiveMinuteAgeSeconds;

  const candleChangedDuringScan =
    first?.dataQuality?.scanFresh === false &&
    Number.isFinite(fiveMinuteAge) &&
    fiveMinuteAge >= FIVE_MINUTES;

  if (!candleChangedDuringScan) {
    return first;
  }

  console.warn(
    '[SCAN RETRY] A new 5m candle closed during the scan; retrying once.'
  );

  // کمی مکث برای اینکه داده کندل بسته‌شده
  // فرصت ثبت‌شدن در API صرافی را داشته باشد.
  await new Promise(resolve => setTimeout(resolve, 2000));

  return await scanGateMarketsOnce();
}

  
  const active = contracts.filter(contract =>
    typeof contract?.name === 'string' &&
    contract.name.endsWith('_USDT') &&
    contract.status === 'trading' &&
    contract.in_delisting !== true
  );

  const liquid = active
    .map(contract => {
      const ticker = tickerMap.get(contract.name);

      const quoteVolume24h = number(
        ticker?.volume_24h_quote
      );

      if (
        !ticker ||
        !positive(number(ticker.last)) ||
        quoteVolume24h == null ||
        quoteVolume24h < CONFIG.MIN_QUOTE_VOLUME_24H
      ) {
        return null;
      }

      return {
        symbol: contract.name,
        quoteVolume24h,
      };
    })
    .filter(Boolean)
    .sort(
      (a, b) => b.quoteVolume24h - a.quoteVolume24h
    );

  const markets = CONFIG.SCAN_LIMIT > 0
    ? liquid.slice(0, CONFIG.SCAN_LIMIT)
    : liquid;

  console.log(
    '[SCAN]',
    'Active:', active.length,
    '| Liquid:', liquid.length,
    '| Scanning:', markets.length,
    '| BTC:', btc.regime
  );

  const results = await mapPool(
    markets,
    CONFIG.CONCURRENCY,
    market => loadMarket(market, asOf)
  );

  const freshTickers = requireArray(
    await requestGate('tickers'),
    'fresh tickers'
  );

  const checkedAtMs = Date.now();
  const checkedAt = new Date(checkedAtMs).toISOString();
  const checkedAtSeconds = checkedAtMs / 1000;

  const freshMap = new Map(
    freshTickers.map(ticker => [
      ticker.contract,
      ticker,
    ])
  );

  const scanAgeSeconds = checkedAtSeconds - asOf;

  const expected5mEnd =
    expectedLast(asOf, FIVE_MINUTES) +
    FIVE_MINUTES;

  const fiveMinuteAgeSeconds =
    checkedAtSeconds - expected5mEnd;

  const freshEnough =
    scanAgeSeconds <= CONFIG.MAX_SCAN_AGE_SECONDS &&
    fiveMinuteAgeSeconds >= 0 &&
    fiveMinuteAgeSeconds < FIVE_MINUTES;

  const filterStats = {
    GLOBAL: {},
    LONG: {},
    SHORT: {},
  };

  function count(side, reason) {
    const group = filterStats[side];

    group[reason] = (group[reason] ?? 0) + 1;
  }

  const candidates = [];
  const watchCandidates = [];

  let failed = 0;
  let usableMarkets = 0;

  for (const result of results) {
    if (result?.__error) {
      failed++;
      count('GLOBAL', 'REQUEST_ERROR');
      continue;
    }

    if (result?.errorCode) {
      count('GLOBAL', result.errorCode);
      continue;
    }

    if (!result) {
      failed++;
      count('GLOBAL', 'EMPTY_RESULT');
      continue;
    }

    usableMarkets++;

    const ticker = freshMap.get(result.symbol);
    const price = number(ticker?.last);

    if (!positive(price)) {
      count('GLOBAL', 'BAD_FRESH_PRICE');
      continue;
    }

    if (!freshEnough) {
      count('GLOBAL', 'DATA_TOO_OLD');
      continue;
    }

    for (const side of ['LONG', 'SHORT']) {
      if (
        side === 'LONG' &&
        !CONFIG.ENABLE_LONG
      ) continue;

      if (
        side === 'SHORT' &&
        !CONFIG.ENABLE_SHORT
      ) continue;

      const breakout = findBreakout(
        side,
        price,
        result.previous5m,
        result.last5m,
        result.volumeRatio,
        result.confirmedReference,
        result.currentReference
      );

      if (breakout) {
        const candidate = buildCandidate(
          result,
          side,
          breakout,
          price,
          ticker,
          checkedAt,
          btc
        );

        if (candidate) {
          candidates.push(candidate);
        } else {
          count(side, 'INVALID_RISK_OR_COST');
        }

        continue;
      }

      const reference = result.currentReference;

      const level = side === 'LONG'
        ? reference.high
        : reference.low;

      const insideDistance = side === 'LONG'
        ? level - price
        : price - level;

      if (
        insideDistance >= 0 &&
        insideDistance <=
          CONFIG.MAX_BREAK_DISTANCE_ATR * reference.atr
      ) {
        watchCandidates.push({
          symbol: result.symbol,
          side,
          status: 'WATCH',
          price,
          level,
          atr1h: reference.atr,
          priceCheckedAt: checkedAt,
          btcChange6hPct: btc.change6hPct,
        });
      } else {
        count(side, 'NO_NEW_BREAKOUT');
      }
    }
  }

  candidates.sort((a, b) => {
    const aConfirmed = a.stage === 'CONFIRMED_5M';
    const bConfirmed = b.stage === 'CONFIRMED_5M';

    if (aConfirmed !== bConfirmed) {
      return bConfirmed ? 1 : -1;
    }

    return (
      (b.quoteVolume24h ?? 0) -
      (a.quoteVolume24h ?? 0)
    );
  });

  const rankedCandidates = candidates.map(
    (candidate, index) => ({
      ...candidate,
      rank: index + 1,
    })
  );

  const success =
    freshEnough &&
    markets.length > 0 &&
    usableMarkets > 0;

  const stats = {
    active: active.length,
    liquid: liquid.length,
    scanned: markets.length,

    success: usableMarkets,
    failed,

    candidates: rankedCandidates.length,

    longCandidates: rankedCandidates.filter(
      item => item.side === 'LONG'
    ).length,

    shortCandidates: rankedCandidates.filter(
      item => item.side === 'SHORT'
    ).length,

    earlyCandidates: rankedCandidates.filter(
      item => item.stage === 'EARLY_UNCONFIRMED'
    ).length,

    confirmedCandidates: rankedCandidates.filter(
      item => item.stage === 'CONFIRMED_5M'
    ).length,

    watchCandidates: watchCandidates.length,

    scanAgeSeconds: round(scanAgeSeconds, 1),
    fiveMinuteAgeSeconds:
      round(fiveMinuteAgeSeconds, 1),

    durationMs: Date.now() - startedAt,
  };

  console.log(
    '[FILTER STATS]',
    JSON.stringify(filterStats)
  );

  console.log(
    '[BREAKOUT SUMMARY]',
    JSON.stringify(stats)
  );

  return {
    success,
    exchange: 'GATE.IO',
    market: 'USDT FUTURES',

    strategyVersion: STRATEGY_VERSION,
    strategyConfig: CONFIG,

    marketRegime: btc.regime,
    btcIntel: btc,

    scannedAt: new Date().toISOString(),

    // همه کاندیداهای واجد شرایط را تحویل فایل اصلی می‌دهد.
    candidates: rankedCandidates,
    rankedCandidates,

    // ممکن است نسخه فعلی index.js این فیلد را نمایش ندهد.
    watchCandidates,

    filterStats,
    nearMisses: [],

    stats,

    dataQuality: {
      scanFresh: freshEnough,
      quoteSourceTimeAvailable: false,
      scanPartial: failed > 0,
    },
  };
}
