/**
 * src/scanner/marketScanner.js
 * 
 * Scalp Sniper Engine v3.6 - Full Market Coverage
 * - Exports scanMarket and getBtcRegime directly for src/index.js compatibility
 * - Scans ALL liquid USDT futures contracts (No arbitrary 30-coin caps)
 * - Candle Synthesizer: Builds 15m structure directly from 5m candles (50% fewer requests)
 * - ICT Sweep & Reclaim detection + 5m MSS confirmation
 * - Single TP Front-running at 75% distance to opposing liquidity
 * - Pure Node.js native fetch with AbortController (Zero Axios)
 */

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';
const REQUEST_TIMEOUT_MS = 6500;
const CONCURRENT_WORKERS = 6;       // Safe concurrency for Gate.io public endpoints
const MIN_24H_VOLUME_USD = 800_000; // Liquid futures only (spread protection)

export class MarketScanner {
  constructor() {
    this.minVolumeUsd = MIN_24H_VOLUME_USD;
  }

  /**
   * Resilient HTTP GET wrapper using native Node.js fetch with timeout
   */
  async safeFetch(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: { 'Accept': 'application/json' },
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Parse raw candlestick data into normalized OHLCV objects
   * Handles both Gate.io array responses and object responses
   */
  parseCandles(rawCandles) {
    if (!Array.isArray(rawCandles)) return [];
    
    return rawCandles.map(c => {
      if (Array.isArray(c)) {
        return {
          time: Number(c[0]),
          volume: Number(c[1]),
          close: Number(c[2]),
          high: Number(c[3]),
          low: Number(c[4]),
          open: Number(c[5])
        };
      }
      return {
        time: Number(c.t || c.time || 0),
        volume: Number(c.v || c.volume || 0),
        close: Number(c.c || c.close || 0),
        high: Number(c.h || c.high || 0),
        low: Number(c.l || c.low || 0),
        open: Number(c.o || c.open || 0)
      };
    })
    .filter(c => c.close > 0 && !isNaN(c.close))
    .sort((a, b) => a.time - b.time); // Ascending order (oldest to newest)
  }

  /**
   * Synthesize 15m candles from 5m candles in RAM
   * Cuts network calls by 50% and protects rate limits
   */
  aggregate5mTo15m(candles5m) {
    if (!candles5m || candles5m.length < 3) return [];

    const grouped = new Map();

    for (const c of candles5m) {
      // Normalize timestamp to seconds if in milliseconds
      const rawTime = c.time > 1e11 ? Math.floor(c.time / 1000) : c.time;
      const bucketTime = Math.floor(rawTime / 900) * 900;
      if (!grouped.has(bucketTime)) {
        grouped.set(bucketTime, []);
      }
      grouped.get(bucketTime).push(c);
    }

    const candles15m = [];
    for (const [time, group] of grouped.entries()) {
      if (group.length === 0) continue;
      
      const open = group[0].open;
      const close = group[group.length - 1].close;
      const high = Math.max(...group.map(item => item.high));
      const low = Math.min(...group.map(item => item.low));
      const volume = group.reduce((sum, item) => sum + item.volume, 0);

      candles15m.push({ time, open, high, low, close, volume });
    }

    return candles15m.sort((a, b) => a.time - b.time);
  }

  /**
   * Calculate Average True Range (ATR)
   */
  calculateAtr(candles, period = 14) {
    if (candles.length < period + 1) return candles[candles.length - 1]?.close * 0.005 || 0.01;
    let trSum = 0;
    for (let i = 1; i <= period; i++) {
      const idx = candles.length - i;
      const current = candles[idx];
      const prev = candles[idx - 1];
      const tr = Math.max(
        current.high - current.low,
        Math.abs(current.high - prev.close),
        Math.abs(current.low - prev.close)
      );
      trSum += tr;
    }
    return trSum / period;
  }

  /**
   * Fetch all tradable USDT futures tickers across the market
   */
  async fetchTickers() {
    console.log('[SCANNER] 🌐 Fetching complete USDT futures catalog from Gate.io...');
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/tickers`;
      const data = await this.safeFetch(url);
      if (!Array.isArray(data)) {
        console.warn('[SCANNER] ⚠️ Tickers response is not an array.');
        return [];
      }

      // Filter active and liquid pairs
      const validTickers = data
        .filter(t => {
          const contract = t.contract || '';
          if (!contract.endsWith('_USDT')) return false;
          // Ignore stablecoin pairs
          if (
            contract.startsWith('USDC_') || 
            contract.startsWith('FDUSD_') || 
            contract.startsWith('USDE_') ||
            contract.startsWith('TUSD_')
          ) return false;

          const volUsd = Number(t.volume_24h_usd || t.volume_24h_quote || t.volume_24h || 0);
          return volUsd >= this.minVolumeUsd;
        })
        .map(t => ({
          contract: t.contract,
          symbol: t.contract,
          lastPrice: Number(t.last),
          change24h: Number(t.change_percentage || 0),
          volume24hUsd: Number(t.volume_24h_usd || t.volume_24h_quote || t.volume_24h || 0)
        }))
        .sort((a, b) => b.volume24hUsd - a.volume24hUsd);

      console.log(`[SCANNER] 🎯 Selected ${validTickers.length} active USDT pairs across the entire market (Vol > $${(this.minVolumeUsd / 1_000).toFixed(0)}k).`);
      return validTickers;
    } catch (err) {
      console.error(`[SCANNER] ❌ Failed to fetch market tickers: ${err.message}`);
      return [];
    }
  }

  /**
   * Determine Bitcoin's broader regime
   */
  async getBtcRegime() {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=BTC_USDT&interval=5m&limit=36`;
      const raw = await this.safeFetch(url);
      const candles5m = this.parseCandles(raw);

      if (candles5m.length < 12) {
        return { regime: 'RANGING', trend: 'NEUTRAL', price: 0, diffPct: 0, change24h: 0 };
      }

      const latest = candles5m[candles5m.length - 1];
      const past = candles5m[candles5m.length - 12]; // ~1 hour ago
      const diffPct = ((latest.close - past.close) / past.close) * 100;

      let regime = 'RANGING';
      let trend = 'NEUTRAL';

      if (diffPct > 0.9) {
        regime = 'TRENDING_BULLISH';
        trend = 'BULLISH';
      } else if (diffPct < -0.9) {
        regime = 'TRENDING_BEARISH';
        trend = 'BEARISH';
      }

      console.log(`[BTC REGIME] Price: $${latest.close.toFixed(1)} | 1h Move: ${diffPct.toFixed(2)}% | Status: ${regime}`);
      return { regime, trend, price: latest.close, diffPct, change24h: diffPct };
    } catch (err) {
      console.warn(`[BTC REGIME] ⚠️ BTC regime fallback to NEUTRAL: ${err.message}`);
      return { regime: 'RANGING', trend: 'NEUTRAL', price: 0, diffPct: 0, change24h: 0 };
    }
  }

  /**
   * Fetch 5m Candlesticks safely
   */
  async fetchCandles5m(contract, limit = 72) {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=${contract}&interval=5m&limit=${limit}`;
      const raw = await this.safeFetch(url);
      return this.parseCandles(raw);
    } catch (err) {
      return [];
    }
  }

  /**
   * Evaluate 15m/5m Structure for High-Probability Scalps
   */
  evaluatePairStructure(contract, candles15m, candles5m) {
    if (candles15m.length < 16 || candles5m.length < 20) {
      return null;
    }

    const atr15m = this.calculateAtr(candles15m, 14);
    const c15_curr = candles15m[candles15m.length - 1];
    const c5_curr = candles5m[candles5m.length - 1];
    const currentPrice = c5_curr.close;

    // Swing levels on 15m (past 20 candles = 5 hours)
    const lookback15m = candles15m.slice(-20, -1);
    const swingHigh15m = Math.max(...lookback15m.map(c => c.high));
    const swingLow15m = Math.min(...lookback15m.map(c => c.low));

    // Check last 4 candles on 15m for Liquidity Sweep & Reclaim
    const recent15m = candles15m.slice(-4);
    
    let isBullishSweep = false;
    let sweepLowPrice = swingLow15m;

    let isBearishSweep = false;
    let sweepHighPrice = swingHigh15m;

    // Bullish Sweep: Price swept below swing low, then reclaimed back above it
    for (const c of recent15m) {
      if (c.low < swingLow15m && c.close >= swingLow15m) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      } else if (c.low < swingLow15m && (c.close - c.low) > (c.high - c.low) * 0.45) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      }
    }

    // Bearish Sweep: Price swept above swing high, then dropped back below it
    for (const c of recent15m) {
      if (c.high > swingHigh15m && c.close <= swingHigh15m) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      } else if (c.high > swingHigh15m && (c.high - c.close) > (c.high - c.low) * 0.45) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      }
    }

    // 5m Local Structure (past 12 candles = 1 hour)
    const recent5m = candles5m.slice(-12);
    const localHigh5m = Math.max(...recent5m.slice(0, -1).map(c => c.high));
    const localLow5m = Math.min(...recent5m.slice(0, -1).map(c => c.low));

    // ----------------------------------------------------
    // Scenario 1: LONG SCALP
    // ----------------------------------------------------
    if (isBullishSweep) {
      const mssTrigger = currentPrice >= localHigh5m || (c5_curr.close > c5_curr.open && c5_curr.close > (c5_curr.high + c5_curr.low) / 2);
      if (mssTrigger) {
        const stopLoss = sweepLowPrice - (atr15m * 0.20);
        const fullDistance = swingHigh15m - currentPrice;
        const targetPrice = currentPrice + (fullDistance * 0.75);

        const risk = currentPrice - stopLoss;
        const reward = targetPrice - currentPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss < currentPrice && targetPrice > currentPrice && rrRatio >= 1.15 && rrRatio <= 5.0) {
          const breakEvenTrigger = currentPrice + (reward * 0.60);
          return {
            id: `${contract}_LONG_${Date.now()}`,
            symbol: contract,
            direction: 'LONG',
            entryPrice: Number(currentPrice.toFixed(6)),
            stopLoss: Number(stopLoss.toFixed(6)),
            targetPrice: Number(targetPrice.toFixed(6)),
            singleTp: Number(targetPrice.toFixed(6)),
            breakEvenTrigger: Number(breakEvenTrigger.toFixed(6)),
            rrRatio: Number(rrRatio.toFixed(2)),
            timeframe: '15m/5m',
            strategy: 'ICT Liquidity Sweep & 5m Reclaim',
            reason: `جاروب نقدینگی کف ۱۵ دقیقه در ${sweepLowPrice.toFixed(4)} و بازپس‌گیری ساختار در ۵ دقیقه`,
            status: 'ACTIVE',
            createdAt: new Date().toISOString(),
            events: [
              {
                timestamp: new Date().toISOString(),
                title: 'صدور سیگنال اسکلپ خرید',
                description: `ورود در ${currentPrice.toFixed(4)} | حد ضرر: ${stopLoss.toFixed(4)} | تارگت فرانت‌ران: ${targetPrice.toFixed(4)}`
              }
            ]
          };
        }
      }
    }

    // ----------------------------------------------------
    // Scenario 2: SHORT SCALP
    // ----------------------------------------------------
    if (isBearishSweep) {
      const mssTrigger = currentPrice <= localLow5m || (c5_curr.close < c5_curr.open && c5_curr.close < (c5_curr.high + c5_curr.low) / 2);
      if (mssTrigger) {
        const stopLoss = sweepHighPrice + (atr15m * 0.20);
        const fullDistance = currentPrice - swingLow15m;
        const targetPrice = currentPrice - (fullDistance * 0.75);

        const risk = stopLoss - currentPrice;
        const reward = currentPrice - targetPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss > currentPrice && targetPrice < currentPrice && rrRatio >= 1.15 && rrRatio <= 5.0) {
          const breakEvenTrigger = currentPrice - (reward * 0.60);
          return {
            id: `${contract}_SHORT_${Date.now()}`,
            symbol: contract,
            direction: 'SHORT',
            entryPrice: Number(currentPrice.toFixed(6)),
            stopLoss: Number(stopLoss.toFixed(6)),
            targetPrice: Number(targetPrice.toFixed(6)),
            singleTp: Number(targetPrice.toFixed(6)),
            breakEvenTrigger: Number(breakEvenTrigger.toFixed(6)),
            rrRatio: Number(rrRatio.toFixed(2)),
            timeframe: '15m/5m',
            strategy: 'ICT Liquidity Sweep & 5m MSS',
            reason: `شکار نقدینگی سقف ۱۵ دقیقه در ${sweepHighPrice.toFixed(4)} و تغییر ساختار ۵ دقیقه به نزولی`,
            status: 'ACTIVE',
            createdAt: new Date().toISOString(),
            events: [
              {
                timestamp: new Date().toISOString(),
                title: 'صدور سیگنال اسکلپ فروش',
                description: `ورود در ${currentPrice.toFixed(4)} | حد ضرر: ${stopLoss.toFixed(4)} | تارگت فرانت‌ران: ${targetPrice.toFixed(4)}`
              }
            ]
          };
        }
      }
    }

    return null;
  }

  /**
   * Main scan routine - Complete Market Coverage
   */
  async scanMarket(providedTickers = null, providedBtcRegime = null) {
    console.log('\n======================================================');
    console.log('🚀 [SCANNER] Starting Full Market Scalp Sniper Scan');
    console.log('======================================================');

    const tickers = (providedTickers && Array.isArray(providedTickers) && providedTickers.length > 0)
      ? providedTickers
      : await this.fetchTickers();

    const btcRegime = providedBtcRegime || await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
      console.warn('[SCANNER] ⚠️ No active tickers available to scan.');
      return [];
    }

    console.log(`[SCANNER] ⚡ Scanning ${tickers.length} pairs across the entire market (5m->15m Synthesis)...`);

    const candidateSignals = [];
    let scannedCount = 0;

    for (let i = 0; i < tickers.length; i += CONCURRENT_WORKERS) {
      const batch = tickers.slice(i, i + CONCURRENT_WORKERS);

      await Promise.all(batch.map(async (ticker) => {
        const contract = ticker.contract || ticker.symbol;
        if (!contract) return;

        try {
          const candles5m = await this.fetchCandles5m(contract, 72);
          if (candles5m.length < 24) return;

          const candles15m = this.aggregate5mTo15m(candles5m);
          scannedCount++;

          const signal = this.evaluatePairStructure(contract, candles15m, candles5m);

          if (signal) {
            console.log(`[SETUP FOUND] 🔥 ${signal.symbol} | ${signal.direction} | Entry: ${signal.entryPrice} | SL: ${signal.stopLoss} | TP: ${signal.targetPrice} | R:R: ${signal.rrRatio}`);
            candidateSignals.push(signal);
          }
        } catch (err) {
          // Gracefully continue
        }
      }));

      if (i + CONCURRENT_WORKERS < tickers.length) {
        await new Promise(res => setTimeout(res, 100));
      }
    }

    console.log(`\n[SCANNER] 🏁 Finished scanning ${scannedCount} liquid futures pairs.`);
    console.log(`[SCANNER] 📊 Total setups identified: ${candidateSignals.length}`);

    // Select top 2 setups by Risk-to-Reward
    const topPicks = candidateSignals
      .sort((a, b) => b.rrRatio - a.rrRatio)
      .slice(0, 2);

    if (topPicks.length > 0) {
      console.log(`[SCANNER] ⭐ Selected Top ${topPicks.length} setup(s) for active tracking.`);
    } else {
      console.log('[SCANNER] 💤 No high-conviction 15m/5m liquidity sweeps active right now. Waiting for fresh structures.');
    }

    console.log('======================================================\n');
    return topPicks;
  }
}

// Instance initialization
export const marketScanner = new MarketScanner();

// Named functions matching index.js imports directly
export async function getBtcRegime(...args) {
  return marketScanner.getBtcRegime(...args);
}

export async function scanMarket(...args) {
  let tickers = null;
  let btcRegime = null;

  if (Array.isArray(args[0])) {
    tickers = args[0];
    btcRegime = args[1];
  } else if (args[0] && typeof args[0] === 'object' && args[0].regime) {
    btcRegime = args[0];
    tickers = Array.isArray(args[1]) ? args[1] : null;
  }

  return marketScanner.scanMarket(tickers, btcRegime);
}

export async function fetchTickers(...args) {
  return marketScanner.fetchTickers(...args);
}

// Export default
export default marketScanner;
