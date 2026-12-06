/**
 * src/services/gate.js
 *
 * Gate.io Futures API client.
 * Normalizes Gate candle responses to a consistent OHLCV format.
 */

const GATE_BASE_URL =
  'https://api.gateio.ws/api/v4';

const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 1200;
const MAX_RETRY_DELAY_MS = 15000;
const CANDLE_CONCURRENCY = 3;
const CANDLE_REQUEST_DELAY_MS = 180;

let requestQueue = Promise.resolve();
let activeCandleRequests = 0;

const pendingCandleResolvers = [];

function sleep(ms) {
  return new Promise(
    resolve => setTimeout(resolve, ms)
  );
}

function safeNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function getRetryAfterMs(
  response,
  attempt
) {
  const retryAfter =
    response?.headers?.get?.('retry-after');

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (
      Number.isFinite(seconds) &&
      seconds >= 0
    ) {
      return Math.min(
        seconds * 1000,
        MAX_RETRY_DELAY_MS
      );
    }

    const dateValue = Date.parse(retryAfter);

    if (Number.isFinite(dateValue)) {
      const delay = dateValue - Date.now();

      if (delay > 0) {
        return Math.min(
          delay,
          MAX_RETRY_DELAY_MS
        );
      }
    }
  }

  return Math.min(
    BASE_RETRY_DELAY_MS *
      2 ** (attempt - 1),
    MAX_RETRY_DELAY_MS
  );
}

async function runWithGlobalThrottle(task) {
  const previous = requestQueue;

  let releaseQueue;

  requestQueue = new Promise(
    resolve => {
      releaseQueue = resolve;
    }
  );

  await previous;

  try {
    return await task();
  } finally {
    releaseQueue();
  }
}

async function acquireCandleSlot() {
  if (
    activeCandleRequests <
    CANDLE_CONCURRENCY
  ) {
    activeCandleRequests++;
    return;
  }

  await new Promise(
    resolve =>
      pendingCandleResolvers.push(
        resolve
      )
  );

  activeCandleRequests++;
}

function releaseCandleSlot() {
  activeCandleRequests = Math.max(
    0,
    activeCandleRequests - 1
  );

  const nextResolver =
    pendingCandleResolvers.shift();

  if (nextResolver) {
    nextResolver();
  }
}

async function gateFetch(
  endpoint,
  params = {},
  retries = MAX_RETRIES
) {
  const url = new URL(
    `${GATE_BASE_URL}${endpoint}`
  );

  Object.entries(params).forEach(
    ([key, value]) => {
      if (
        value !== undefined &&
        value !== null
      ) {
        url.searchParams.append(
          key,
          String(value)
        );
      }
    }
  );

  let lastError = null;

  for (
    let attempt = 1;
    attempt <= retries;
    attempt++
  ) {
    const controller =
      new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS
    );

    try {
      const response = await fetch(
        url.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent':
              'GateFuturesScanner/3.0'
          },
          signal: controller.signal
        }
      );

      if (!response.ok) {
        const error = new Error(
          `Gate API Error ${response.status}: ${response.statusText}`
        );

        error.status = response.status;
        error.response = response;

        lastError = error;

        const retryable =
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500;

        if (
          !retryable ||
          attempt >= retries
        ) {
          throw error;
        }

        const delay =
          getRetryAfterMs(
            response,
            attempt
          );

        console.warn(
          `[GATE] ${response.status} on ${endpoint}; retry ${attempt}/${retries - 1} in ${delay}ms`
        );

        await sleep(delay);
        continue;
      }

      return await response.json();
    } catch (error) {
      lastError = error;

      const status =
        error?.status ?? null;

      const retryable =
        error?.name === 'AbortError' ||
        status === 408 ||
        status === 429 ||
        status >= 500;

      if (
        !retryable ||
        attempt >= retries
      ) {
        throw error;
      }

      const delay = Math.min(
        BASE_RETRY_DELAY_MS *
          2 ** (attempt - 1),
        MAX_RETRY_DELAY_MS
      );

      console.warn(
        `[GATE] ${error.message}; retry ${attempt}/${retries - 1} in ${delay}ms`
      );

      await sleep(delay);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw (
    lastError ??
    new Error(
      `Gate API request failed: ${endpoint}`
    )
  );
}

function normalizeTimestamp(value) {
  const raw = safeNumber(value, 0);

  if (raw <= 0) {
    return 0;
  }

  if (raw < 100000000000) {
    return raw * 1000;
  }

  if (raw < 1000000000000) {
    return raw * 1000;
  }

  return raw;
}

function normalizeCandle(candle) {
  if (Array.isArray(candle)) {
    return {
      time: normalizeTimestamp(candle[0]),
      volume: safeNumber(candle[1]),
      close: safeNumber(candle[2]),
      high: safeNumber(candle[3]),
      low: safeNumber(candle[4]),
      open: safeNumber(candle[5]),
      quoteVolume: safeNumber(candle[6])
    };
  }

  return {
    time: normalizeTimestamp(
      candle?.t ??
      candle?.time ??
      candle?.timestamp ??
      0
    ),
    volume: safeNumber(
      candle?.v ??
      candle?.volume ??
      0
    ),
    close: safeNumber(
      candle?.c ??
      candle?.close ??
      0
    ),
    high: safeNumber(
      candle?.h ??
      candle?.high ??
      0
    ),
    low: safeNumber(
      candle?.l ??
      candle?.low ??
      0
    ),
    open: safeNumber(
      candle?.o ??
      candle?.open ??
      0
    ),
    quoteVolume: safeNumber(
      candle?.sum ??
      candle?.quote_volume ??
      candle?.quoteVolume ??
      0
    )
  };
}

function normalizeCandles(rawCandles) {
  if (!Array.isArray(rawCandles)) {
    return [];
  }

  return rawCandles
    .map(normalizeCandle)
    .filter(candle =>
      candle.time > 0 &&
      candle.close > 0 &&
      candle.high > 0 &&
      candle.low > 0 &&
      candle.open > 0
    )
    .sort(
      (first, second) =>
        first.time - second.time
    );
}

export async function fetchContracts() {
  try {
    const contracts =
      await runWithGlobalThrottle(
        () =>
          gateFetch(
            '/futures/usdt/contracts'
          )
      );

    if (!Array.isArray(contracts)) {
      return [];
    }

    return contracts.map(contract => ({
      name: contract.name,
      type: contract.type,
      markPrice: safeNumber(
        contract.mark_price
      ),
      in_delisting: Boolean(
        contract.in_delisting
      ),
      orderSizeMin: safeNumber(
        contract.order_size_min,
        1
      ),
      multiplier: safeNumber(
        contract.multiplier,
        1
      )
    }));
  } catch (error) {
    console.error(
      `Error fetching Gate contracts: ${error.message}`
    );

    return [];
  }
}

export async function fetchTickers() {
  try {
    const tickers =
      await runWithGlobalThrottle(
        () =>
          gateFetch(
            '/futures/usdt/tickers'
          )
      );

    if (!Array.isArray(tickers)) {
      return [];
    }

    return tickers.map(ticker => ({
      contract: ticker.contract,
      last: safeNumber(ticker.last),
      low_24h: safeNumber(ticker.low_24h),
      high_24h: safeNumber(ticker.high_24h),
      volume_24h: safeNumber(
        ticker.volume_24h
      ),
      volume_24h_quote: safeNumber(
        ticker.volume_24h_quote ??
        ticker.volume_24h_settle
      ),
      change_percentage: safeNumber(
        ticker.change_percentage
      ),
      in_delisting: Boolean(
        ticker.in_delisting
      )
    }));
  } catch (error) {
    console.error(
      `Error fetching Gate tickers: ${error.message}`
    );

    return [];
  }
}

export async function fetchCandles(
  contract,
  interval = '15m',
  limit = 100
) {
  await acquireCandleSlot();

  try {
    const rawCandles =
      await runWithGlobalThrottle(
        () =>
          gateFetch(
            '/futures/usdt/candlesticks',
            {
              contract,
              interval,
              limit
            }
          )
      );

    const normalized =
      normalizeCandles(rawCandles);

    if (
      normalized.length === 0 &&
      rawCandles.length > 0
    ) {
      console.warn(
        `[GATE] No valid candles after normalization for ${contract} (${interval}); raw sample: ${JSON.stringify(rawCandles[0]).slice(0, 300)}`
      );
    }

    return normalized;
  } catch (error) {
    console.error(
      `Error fetching candles for ${contract} (${interval}): ${error.message}`
    );

    return [];
  } finally {
    releaseCandleSlot();

    await sleep(
      CANDLE_REQUEST_DELAY_MS
    );
  }
}

export const getCandles = fetchCandles;
export const getTickers = fetchTickers;
export const getContracts = fetchContracts;
export const fetchGateCandles = fetchCandles;
