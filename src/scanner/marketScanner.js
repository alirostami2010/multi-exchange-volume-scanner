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

export const STRATEGY_VERSION = 'gate-prebreak-v1';

export const CONFIG = Object.freeze({
  MODE: 'PRE_BREAK',

  ENABLE_LONG: true,
  ENABLE_SHORT: true,

  MIN_QUOTE_VOLUME_24H: 1500000,
  SCAN_LIMIT: 0,
  TOP_COUNT: Number.MAX_SAFE_INTEGER,

  CONCURRENCY: 4,

  RANGE_CANDLES_15M: 12,
  MAX_RANGE_ATR: 4.5,
  NEAR_EDGE_ATR: 0.5,
  MAX_PRICE_DRIFT_ATR: 0.5,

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
const M15 = 900;
const M5 = 300;

function iso(seconds) {
  return new Date(seconds * 1000).toISOString();
}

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

function percentChange(from, to) {
  if (!positive(from) || !positive(to)) return null;
  return ((to / from) - 1) * 100;
}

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

    const old = byTime.get(time);

    if (old && old.signature !== signature) {
      throw new Error('CONFLICTING_CANDLES');
    }

    if (!old) {
      byTime.set(time, { candle, signature });
    }
  }

  return [...byTime.values()]
    .map(item => item.candle)
    .sort((a, b) => a.time - b.time);
}

function continuous(candles, count, seconds, lastTime) {
  if (candles.length < count) return false;

  const recent = candles.slice(-count);

  if (recent.at(-1).time !== lastTime) return false;

  for (let i = 1; i < recent.length; i++) {
    if (recent[i].time - recent[i - 1].time !== seconds) {
      return false;
    }
  }

  return true;
}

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
    const change = closes[i] - closes[i - 1];
    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }

  gain /= period;
  loss /= period;

  function current() {
    if (gain === 0 && loss === 0) return 50;
    if (loss === 0) return 100;
    return 100 - 100 / (1 + gain / loss);
  }

  output[period] = current();

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];

    gain =
      (gain * (period - 1) + Math.max(change, 0)) /
      period;

    loss =
      (loss * (period - 1) + Math.max(-change, 0)) /
      period;

    output[i] = current();
  }

  return output;
}

/*
 * این تابع برای سازگاری با signalTracker.js نیز
 * صادر می‌شود.
 */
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

  const ranges = [];
  const plusMoves = [];
  const minusMoves = [];

  candles.forEach((candle, index) => {
    const previous = candles[index - 1];

    ranges.push(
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

    plusMoves.push(up > down && up > 0 ? up : 0);
    minusMoves.push(down > up && down > 0 ? down : 0);
  });

  const atrValues = wilder(ranges);
  const plusSmooth = wilder(plusMoves);
  const minusSmooth = wilder(minusMoves);

  const plusDI = atrValues.map((atr, index) =>
    positive(atr) && Number.isFinite(plusSmooth[index])
      ? 100 * plusSmooth[index] / atr
      : null
  );

  const minusDI = atrValues.map((atr, index) =>
    positive(atr) && Number.isFinite(minusSmooth[index])
      ? 100 * minusSmooth[index] / atr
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

    const volumes = previous20.map(item =>
      quoteAvailable
        ? item.quoteTurnover
        : item.volumeContracts
    );

    const validVolumes =
      volumes.length === 20 &&
      volumes.every(value =>
        Number.isFinite(value) && value >= 0
      );

    const baseline = validVolumes
      ? mean(volumes)
      : null;

    const volume = quoteAvailable
      ? candle.quoteTurnover
      : candle.volumeContracts;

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

      volumeRatio:
        positive(baseline) &&
        Number.isFinite(volume) &&
        volume >= 0
          ? volume / baseline
          : null,
    };
  });
}

/*
 * برای سازگاری با ردیاب موجود؛ حجم کندل جاری
 * به‌صورت ساختگی به حجم یک کندل کامل تبدیل نمی‌شود.
 */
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

/*
 * این تابع برای سازگاری با ردیاب قدیمی حفظ شده است.
 */
export async function analyzeBtcDeep(
  asOf = Date.now() / 1000
) {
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
    const c15raw = cleanCandles(raw15m, M15, asOf);

    if (
      !continuous(c4raw, 55, 14400, expectedLast(asOf, 14400)) ||
      !continuous(c15raw, 30, M15, expectedLast(asOf, M15))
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

    const labels = {
      BULLISH: 'صعودی بر اساس EMA چهار‌ساعته',
      BEARISH: 'نزولی بر اساس EMA چهار‌ساعته',
      NEUTRAL: 'خنثی بر اساس EMA چهار‌ساعته',
    };

    return {
      regime,
      regimeFa: labels[regime],
      rsi4h: round(last4.rsi, 1),
      rsi15m: round(last15.rsi, 1),
      adx4h: round(last4.adx, 1),
      nextMoveForecast: 'جهت بعدی BTC قطعی نیست.',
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
    'این پیام سفارش واقعی ثبت نمی‌کند.',
  ].join('\n');
}

function btcSnapshot(hourly, asOf) {
  if (!continuous(
    hourly,
    60,
    HOUR,
    expectedLast(asOf, HOUR)
  )) {
    return null;
  }

  const calculated = indicators(hourly);
  const last = calculated.at(-1);

  const change1h = percentChange(
    hourly.at(-2).close,
    hourly.at(-1).close
  );

  const change6h = percentChange(
    hourly.at(-7).close,
    hourly.at(-1).close
  );

  if (
    !Number.isFinite(change1h) ||
    !Number.isFinite(change6h)
  ) {
    return null;
  }

  let regime = 'NEUTRAL';

  if (
    last.close > last.ema50 &&
    last.ema20 > last.ema50
  ) {
    regime = 'BULLISH';
  } else if (
    last.close < last.ema50 &&
    last.ema20 < last.ema50
  ) {
    regime = 'BEARISH';
  }

  const labels = {
    BULLISH: 'صعودی بر اساس EMA یک‌ساعته',
    BEARISH: 'نزولی بر اساس EMA یک‌ساعته',
    NEUTRAL: 'خنثی بر اساس EMA یک‌ساعته',
  };

  return {
    regime,
    regimeFa: labels[regime],

    change1hPct: round(change1h, 2),
    change6hPct: round(change6h, 2),

    lastClosedHourEndUtc:
      iso(hourly.at(-1).time + HOUR),

    rsi4h: null,
    rsi15m: null,
    adx4h: null,

    nextMoveForecast:
      'حرکت بعدی BTC از این داده قابل تضمین نیست.',
  };
}

function volumeRatio5m(candles) {
  if (candles.length < 21) return null;

  const previous20 = candles.slice(-21, -1);
  const last = candles.at(-1);

  const volumes = previous20.map(
    candle => candle.volumeContracts
  );

  if (
    volumes.some(
      value => !Number.isFinite(value) || value < 0
    ) ||
    !Number.isFinite(last.volumeContracts) ||
    last.volumeContracts < 0
  ) {
    return null;
  }

  const baseline = median(volumes);

  if (!positive(baseline)) return null;

  return last.volumeContracts / baseline;
}

function coinChangeAtBtcTime(
  candles15m,
  btcHourEnd
) {
  const endCandle = candles15m.find(
    candle => candle.time + M15 === btcHourEnd
  );

  const oldCandle = candles15m.find(
    candle =>
      candle.time + M15 === btcHourEnd - 6 * HOUR
  );

  if (!endCandle || !oldCandle) return null;

  return percentChange(
    oldCandle.close,
    endCandle.close
  );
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

async function loadMarket(market, asOf, btcHourEnd) {
  const [raw15m, raw5m] = await Promise.all([
    requestGate('candlesticks', {
      contract: market.symbol,
      interval: '15m',
      limit: 90,
    }),

    requestGate('candlesticks', {
      contract: market.symbol,
      interval: '5m',
      limit: 30,
    }),
  ]);

  const c15 = cleanCandles(raw15m, M15, asOf);
  const c5 = cleanCandles(raw5m, M5, asOf);

  if (
    !continuous(c15, 60, M15, expectedLast(asOf, M15))
  ) {
    return {
      symbol: market.symbol,
      errorCode: 'INCOMPLETE_15M',
    };
  }

  if (
    !continuous(c5, 21, M5, expectedLast(asOf, M5))
  ) {
    return {
      symbol: market.symbol,
      errorCode: 'INCOMPLETE_5M',
    };
  }

  const last5 = c5.at(-1);
  const previous5 = c5.at(-2);

  /*
   * محدوده ۱۵دقیقه‌ای باید قبل از شروع آخرین
   * کندل پنج‌دقیقه‌ای بسته شده باشد.
   */
  const prior15 = c15.filter(
    candle => candle.time + M15 <= last5.time
  );

  if (
    !continuous(
      prior15,
      55,
      M15,
      expectedLast(last5.time, M15)
    )
  ) {
    return {
      symbol: market.symbol,
      errorCode: 'INCOMPLETE_PREVIOUS_RANGE',
    };
  }

  const calculated15 = indicators(prior15);
  const last15 = calculated15.at(-1);

  const rangeCandles = calculated15.slice(
    -CONFIG.RANGE_CANDLES_15M
  );

  const rangeHigh = Math.max(
    ...rangeCandles.map(candle => candle.high)
  );

  const rangeLow = Math.min(
    ...rangeCandles.map(candle => candle.low)
  );

  if (
    !positive(last15.atr) ||
    !positive(rangeHigh) ||
    !positive(rangeLow) ||
    rangeHigh <= rangeLow
  ) {
    return {
      symbol: market.symbol,
      errorCode: 'INVALID_RANGE_OR_ATR',
    };
  }

  return {
    symbol: market.symbol,
    quoteVolume24h: market.quoteVolume24h,

    last5,
    previous5,

    volumeRatio5m: volumeRatio5m(c5),

    prior15: calculated15,
    last15,

    rangeHigh,
    rangeLow,
    atr15: last15.atr,

    rangeEndUtc:
      iso(rangeCandles.at(-1).time + M15),

    coinChange6hPct:
      coinChangeAtBtcTime(c15, btcHourEnd),
  };
}

function detectPreBreak(market, price) {
  const {
    last5,
    previous5,
    last15,
    prior15,
    rangeHigh,
    rangeLow,
    atr15,
  } = market;

  /*
   * اگر قیمت جدید از آخرین کندل بسته‌شده خیلی
   * فاصله گرفته باشد، هشدار اولیه صادر نمی‌کنیم.
   */
  if (
    Math.abs(price - last5.close) >
    CONFIG.MAX_PRICE_DRIFT_ATR * atr15
  ) {
    return null;
  }

  const insideRange =
    price >= rangeLow &&
    price <= rangeHigh;

  if (!insideRange) return null;

  const bullish5m =
    last5.close > last5.open &&
    last5.close > previous5.high &&
    price >= previous5.high;

  const bearish5m =
    last5.close < last5.open &&
    last5.close < previous5.low &&
    price <= previous5.low;

  const nearHigh =
    rangeHigh - price <=
    CONFIG.NEAR_EDGE_ATR * atr15;

  const nearLow =
    price - rangeLow <=
    CONFIG.NEAR_EDGE_ATR * atr15;

  const rangeWidth = rangeHigh - rangeLow;

  const compressed =
    rangeWidth <= CONFIG.MAX_RANGE_ATR * atr15;

  const recent15 = prior15.slice(-4);

  const longCorrection = recent15.some(candle =>
    candle.close < candle.open ||
    (
      Number.isFinite(candle.ema20) &&
      candle.low <= candle.ema20 + atr15 * 0.25
    )
  );

  const shortCorrection = recent15.some(candle =>
    candle.close > candle.open ||
    (
      Number.isFinite(candle.ema20) &&
      candle.high >= candle.ema20 - atr15 * 0.25
    )
  );

  const trendLong =
    last15.ema20 > last15.ema50;

  const trendShort =
    last15.ema20 < last15.ema50;

  const nearEma20 =
    Math.abs(price - last15.ema20) <=
    atr15 * 0.75;

  /*
   * ۱. نفوذ و بازگشت از لبه رنج.
   */
  if (
    bullish5m &&
    nearLow &&
    last5.low < rangeLow &&
    last5.close > rangeLow
  ) {
    return {
      side: 'LONG',
      setup: 'PRE_RANGE_REBOUND',
      label: 'بازگشت احتمالی از کف رنج',
      level: rangeLow,
    };
  }

  if (
    bearish5m &&
    nearHigh &&
    last5.high > rangeHigh &&
    last5.close < rangeHigh
  ) {
    return {
      side: 'SHORT',
      setup: 'PRE_RANGE_REBOUND',
      label: 'بازگشت احتمالی از سقف رنج',
      level: rangeHigh,
    };
  }

  /*
   * ۲. نشانه احتمالی پایان اصلاح.
   */
  if (
    bullish5m &&
    trendLong &&
    longCorrection &&
    nearEma20 &&
    price < rangeHigh
  ) {
    return {
      side: 'LONG',
      setup: 'PRE_PULLBACK',
      label: 'نشانه احتمالی پایان اصلاح صعودی',
      level: last15.ema20,
    };
  }

  if (
    bearish5m &&
    trendShort &&
    shortCorrection &&
    nearEma20 &&
    price > rangeLow
  ) {
    return {
      side: 'SHORT',
      setup: 'PRE_PULLBACK',
      label: 'نشانه احتمالی پایان اصلاح نزولی',
      level: last15.ema20,
    };
  }

  /*
   * ۳. فشردگی و نزدیک‌شدن به لبه محدوده.
   */
  if (
    compressed &&
    bullish5m &&
    nearHigh &&
    price <= rangeHigh
  ) {
    return {
      side: 'LONG',
      setup: 'PRE_COMPRESSION',
      label: 'فشردگی و نزدیک‌شدن به سقف رنج',
      level: rangeHigh,
    };
  }

  if (
    compressed &&
    bearish5m &&
    nearLow &&
    price >= rangeLow
  ) {
    return {
      side: 'SHORT',
      setup: 'PRE_COMPRESSION',
      label: 'فشردگی و نزدیک‌شدن به کف رنج',
      level: rangeLow,
    };
  }

  return null;
}

function buildCandidate(
  market,
  setup,
  price,
  ticker,
  checkedAt,
  asOf,
  btc
) {
  const long = setup.side === 'LONG';
  const atr = market.atr15;

  const width = Math.min(
    atr * CONFIG.ENTRY_BAND_ATR,
    price * CONFIG.MAX_ENTRY_BAND_PCT / 100
  );

  const entryLow = price - width;
  const entryHigh = price + width;

  const entry = long ? entryHigh : entryLow;

  const stop = long
    ? Math.min(
        market.last5.low,
        market.previous5.low
      ) - atr * CONFIG.STOP_BUFFER_ATR
    : Math.max(
        market.last5.high,
        market.previous5.high
      ) + atr * CONFIG.STOP_BUFFER_ATR;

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
    multiplier =>
      entry + direction * risk * multiplier
  );

  if (!prices.every(positive)) return null;

  const targets = prices.map((target, index) => {
    const gain = long
      ? target - entry
      : entry - target;

    return {
      level: index + 1,
      price: target,
      zoneLow: target,
      zoneHigh: target,

      // هدف محاسباتی است، نه پیوت تاریخی.
      source: 'HYPOTHETICAL_R_MULTIPLE',
      timeframes: [],
      touches: null,

      pct: round(gain / entry * 100, 2),
      rrNet: round(
        riskReward(setup.side, entry, stop, target),
        2
      ),
    };
  });

  const rr1 = riskReward(
    setup.side,
    entry,
    stop,
    targets[0].price
  );

  const rr2 = riskReward(
    setup.side,
    entry,
    stop,
    targets[1].price
  );

  if (!Number.isFinite(rr1) || rr1 <= 0) {
    return null;
  }

  const coinChange = market.coinChange6hPct;

  const relativeToBtc =
    Number.isFinite(coinChange)
      ? round(coinChange - btc.change6hPct, 2)
      : null;

  const currentSpread = spreadPct(ticker);

  const checklist = {
    passedCount: 0,
    totalCount: 0,
    matchPct: 'محاسبه نشده',

    badgeLabel: '⚠️ هشدار اولیه پیش از شکست',

    verdictTitle:
      'وضعیت اولیه است؛ حرکت بزرگ یا سود تأیید نشده است.',

    items: [],
  };

  return {
    symbol: market.symbol,
    contract: market.symbol,
    side: setup.side,

    setup: setup.setup,
    stage: 'PRE_BREAK',
    strategyVersion: STRATEGY_VERSION,

    status: setup.side + '_ENTRY',
    statusLabel: setup.side + ' | ' + setup.label,

    isIntrabar: false,

    price,
    lastCheckedPrice: price,
    priceCheckedAt: checkedAt,

    // زمان واقعی آخرین معامله در تیکر تأیید نشده است.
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

    rangeHigh: market.rangeHigh,
    rangeLow: market.rangeLow,
    rangeEndUtc: market.rangeEndUtc,

    breakoutLevel: setup.level,
    atr15m: atr,

    volumeRatio5m: market.volumeRatio5m == null
      ? null
      : round(market.volumeRatio5m, 2),

    spreadPct: currentSpread == null
      ? null
      : round(currentSpread, 3),

    coinChange6hPct: Number.isFinite(coinChange)
      ? round(coinChange, 2)
      : null,

    relativeToBtc6hPct: relativeToBtc,

    quoteVolume24h:
      number(ticker?.volume_24h_quote) ??
      market.quoteVolume24h,

    change24h: number(ticker?.change_percentage),

    triggerCandleTime: iso(market.last5.time),
    triggerCandleEndUtc: iso(market.last5.time + M5),

    dataAsOfUtc: iso(asOf),
    analyzedAt: checkedAt,

    validUntil: new Date(
      Date.parse(checkedAt) +
      CONFIG.ENTRY_VALID_MINUTES * 60 * 1000
    ).toISOString(),

    reasons: [
      setup.label,
      'قیمت دریافتی هنگام بررسی داخل محدوده مرجع بود',
      market.volumeRatio5m == null
        ? 'حجم مقایسه‌ای پنج‌دقیقه‌ای نامشخص'
        : 'حجم کندل بسته‌شده پنج‌دقیقه‌ای: ' +
          round(market.volumeRatio5m, 2) +
          ' برابر میانه ۲۰ کندل قبلی',
    ],

    riskNote:
      'هشدار اولیه و سطوح فرضی‌اند؛ ' +
      'پایان اصلاح و حرکت بزرگ تأیید نشده‌اند. ' +
      'سفارش واقعی ثبت نمی‌شود.',

    // امتیاز یا احتمال موفقیت آماری محاسبه نشده است.
    score: 0,
    rankScore: 0,
    grade: 'UNRATED',

    entryChecklist: checklist,

    liveInsight: {
      confidencePct: 'محاسبه نشده',
      movePhase: setup.label,

      manipulationStatus:
        'نیت معامله‌گران از داده موجود مشخص نیست.',

      entryInstruction:
        'هشدار اولیه است؛ قبل از هر تصمیم قیمت و ریسک را بررسی کنید.',

      targetProjection:
        'اهداف مضرب فرضی ریسک هستند و مقاومت تاریخی محسوب نمی‌شوند.',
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

      volume5mAvailable:
        market.volumeRatio5m != null,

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

async function scanOnce() {
  const startedAt = Date.now();
  const asOf = startedAt / 1000;

  const [contractsRaw, tickersRaw, btcRaw] =
    await Promise.all([
      requestGate('contracts'),
      requestGate('tickers'),

      requestGate('candlesticks', {
        contract: 'BTC_USDT',
        interval: '1h',
        limit: 90,
      }),
    ]);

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

  const btc = btcSnapshot(btcHourly, asOf);

  if (!btc) {
    throw new Error(
      'BTC_DATA_INCOMPLETE: no new alerts issued'
    );
  }

  const btcHourEnd =
    btcHourly.at(-1).time + HOUR;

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
      (a, b) =>
        b.quoteVolume24h - a.quoteVolume24h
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
    market => loadMarket(market, asOf, btcHourEnd)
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

  const scanAgeSeconds =
    checkedAtSeconds - asOf;

  const last5mEnd =
    expectedLast(asOf, M5) + M5;

  const fiveMinuteAgeSeconds =
    checkedAtSeconds - last5mEnd;

  const candleRolledDuringScan =
    fiveMinuteAgeSeconds >= M5;

  const freshEnough =
    scanAgeSeconds >= 0 &&
    scanAgeSeconds <= CONFIG.MAX_SCAN_AGE_SECONDS &&
    fiveMinuteAgeSeconds >= 0 &&
    !candleRolledDuringScan;

  const filterStats = {
    GLOBAL: {},
    LONG: {},
    SHORT: {},
  };

  function count(group, reason) {
    const target = filterStats[group];

    target[reason] = (target[reason] ?? 0) + 1;
  }

  const candidates = [];
  const watchCandidates = [];

  let failed = 0;
  let usableMarkets = 0;

  for (const result of results) {
    if (result?.__error) {
      failed++;
      count('GLOBAL', 'REQUEST_OR_PARSE_ERROR');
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

    const setup = detectPreBreak(result, price);

    if (setup) {
      if (
        setup.side === 'LONG' &&
        !CONFIG.ENABLE_LONG
      ) continue;

      if (
        setup.side === 'SHORT' &&
        !CONFIG.ENABLE_SHORT
      ) continue;

      const candidate = buildCandidate(
        result,
        setup,
        price,
        ticker,
        checkedAt,
        asOf,
        btc
      );

      if (candidate) {
        candidates.push(candidate);
      } else {
        count(setup.side, 'INVALID_RISK_OR_COST');
      }

      continue;
    }

    /*
     * موارد نزدیک سطح که هنوز نشانه اولیه
     * پنج‌دقیقه‌ای ندارند، فقط برای رصد هستند.
     */
    const inside =
      price >= result.rangeLow &&
      price <= result.rangeHigh;

    if (!inside) {
      count('GLOBAL', 'OUTSIDE_RANGE');
      continue;
    }

    if (
      result.rangeHigh - price <=
      CONFIG.NEAR_EDGE_ATR * result.atr15
    ) {
      watchCandidates.push({
        symbol: result.symbol,
        side: 'LONG',
        status: 'WATCH',

        price,
        level: result.rangeHigh,
        atr15m: result.atr15,

        priceCheckedAt: checkedAt,
        btcChange6hPct: btc.change6hPct,

        note:
          'نزدیک سقف رنج؛ جهت حرکت تأیید نشده است.',
      });
    }

    if (
      price - result.rangeLow <=
      CONFIG.NEAR_EDGE_ATR * result.atr15
    ) {
      watchCandidates.push({
        symbol: result.symbol,
        side: 'SHORT',
        status: 'WATCH',

        price,
        level: result.rangeLow,
        atr15m: result.atr15,

        priceCheckedAt: checkedAt,
        btcChange6hPct: btc.change6hPct,

        note:
          'نزدیک کف رنج؛ جهت حرکت تأیید نشده است.',
      });
    }
  }

  /*
   * مرتب‌سازی بر اساس حجم بازار است؛
   * به معنی رتبه‌بندی احتمال موفقیت نیست.
   */
  candidates.sort((a, b) =>
    (b.quoteVolume24h ?? 0) -
    (a.quoteVolume24h ?? 0)
  );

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
    '[PREBREAK SUMMARY]',
    JSON.stringify(stats)
  );

  for (const candidate of rankedCandidates) {
    console.log(
      '[PREBREAK CANDIDATE]',
      JSON.stringify({
        symbol: candidate.symbol,
        side: candidate.side,
        setup: candidate.setup,
        stage: candidate.stage,
        price: candidate.lastCheckedPrice,
        priceCheckedAt: candidate.priceCheckedAt,
        triggerCandleEndUtc:
          candidate.triggerCandleEndUtc,
      })
    );
  }

  return {
    success,

    exchange: 'GATE.IO',
    market: 'USDT FUTURES',

    strategyVersion: STRATEGY_VERSION,
    strategyConfig: CONFIG,

    marketRegime: btc.regime,
    btcIntel: btc,

    scannedAt: new Date().toISOString(),

    candidates: rankedCandidates,
    rankedCandidates,
    watchCandidates,

    filterStats,
    nearMisses: [],

    stats,

    dataQuality: {
      scanFresh: freshEnough,
      candleRolledDuringScan,
      quoteSourceTimeAvailable: false,
      scanPartial: failed > 0,
    },
  };
}

export async function scanGateMarkets() {
  const first = await scanOnce();

  if (!first?.dataQuality?.candleRolledDuringScan) {
    return first;
  }

  console.warn(
    '[SCAN RETRY] A new 5m candle closed during the scan; retrying once.'
  );

  await sleep(2000);

  return await scanOnce();
}

