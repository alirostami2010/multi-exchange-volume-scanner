const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';

/**
 * ارسال درخواست HTTP به Gate.io با سیستم تلاش مجدد خودکار (Retry) و مدیریت خطا
 */
async function gateFetch(endpoint, params = {}, retries = 3, delayMs = 1500) {
  const url = new URL(`${GATE_BASE_URL}${endpoint}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      url.searchParams.append(key, String(value));
    }
  });

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'GateFuturesScanner/2.1'
        },
        signal: AbortSignal.timeout(20000)
      });

      if (!response.ok) {
        throw new Error(`Gate API Error ${response.status}: ${response.statusText}`);
      }

      return await response.json();
    } catch (error) {
      if (attempt === retries) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
    }
  }
}

/**
 * دریافت لیست قراردادهای فعال بخش فیوچرز USDT
 */
export async function fetchContracts() {
  try {
    const contracts = await gateFetch('/futures/usdt/contracts');
    if (!Array.isArray(contracts)) return [];
    return contracts.map(c => ({
      name: c.name,
      type: c.type,
      markPrice: parseFloat(c.mark_price || '0'),
      in_delisting: Boolean(c.in_delisting),
      orderSizeMin: parseFloat(c.order_size_min || '1'),
      multiplier: parseFloat(c.multiplier || '1')
    }));
  } catch (err) {
    console.error('Error fetching Gate contracts:', err.message);
    return [];
  }
}

/**
 * دریافت آمار لحظه‌ای تیکرها و حجم ۲۴ ساعته
 */
export async function fetchTickers() {
  try {
    const tickers = await gateFetch('/futures/usdt/tickers');
    if (!Array.isArray(tickers)) return [];
    return tickers.map(t => ({
      contract: t.contract,
      last: parseFloat(t.last || '0'),
      low_24h: parseFloat(t.low_24h || '0'),
      high_24h: parseFloat(t.high_24h || '0'),
      volume_24h: parseFloat(t.volume_24h || '0'),
      volume_24h_quote: parseFloat(t.volume_24h_quote || t.volume_24h_settle || '0'),
      change_percentage: parseFloat(t.change_percentage || '0')
    }));
  } catch (err) {
    console.error('Error fetching Gate tickers:', err.message);
    return [];
  }
}

/**
 * دریافت کندل‌استیک‌های فیوچرز با مرتب‌سازی صعودی زمانی
 * @param {string} contract - نام جفت‌ارز (مثال: 'BTC_USDT')
 * @param {string} interval - تایم‌فریم ('1m', '5m', '15m', '1h')
 * @param {number} limit - تعداد کندل (حداکثر ۱۰۰۰)
 */
export async function fetchCandles(contract, interval = '5m', limit = 100) {
  try {
    const rawCandles = await gateFetch('/futures/usdt/candlesticks', {
      contract,
      interval,
      limit
    });

    if (!Array.isArray(rawCandles)) return [];

    // تبدیل ساختار بازگشتی Gate.io به مدل محاسباتی استاندارد
    const normalized = rawCandles.map(c => {
      // Gate ممکن است آبجکت { t, o, c, h, l, v, sum } بازگرداند
      const time = Number(c.t) * 1000;
      const open = parseFloat(c.o);
      const high = parseFloat(c.h);
      const low = parseFloat(c.l !== undefined ? c.l : c.low);
      const close = parseFloat(c.c);
      const volume = parseFloat(c.sum || c.v || 0);

      return {
        time,
        open,
        high,
        low,
        close,
        volume
      };
    });

    // مرتب‌سازی صعودی زمانی (قدیمی‌ترین به جدیدترین)
    normalized.sort((a, b) => a.time - b.time);

    return normalized;
  } catch (err) {
    console.error(`Error fetching candles for ${contract} (${interval}):`, err.message);
    return [];
  }
}

// صادرات نام‌های مستعار (Alias) برای سازگاری با فایل‌های قدیمی پروژه
export const getCandles = fetchCandles;
export const getTickers = fetchTickers;
export const getContracts = fetchContracts;
export const fetchGateCandles = fetchCandles;
