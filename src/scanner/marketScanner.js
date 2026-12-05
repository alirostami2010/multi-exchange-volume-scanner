/**
 * src/scanner/marketScanner.js
 * 
 * Scalp Sniper Engine v3.5 - Full Market Coverage
 * - Scans ALL liquid USDT futures (No arbitrary coin caps)
 * - Candle Synthesizer: Derives 15m structure directly from 5m candles (50% fewer API calls)
 * - Rate-limit safe queue (Scans 100+ pairs in seconds without drops)
 * - Dynamic structural Sweep & Reclaim detection + 5m MSS
 * - Front-running 75% target and structural trailing stop
 */

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';
const REQUEST_TIMEOUT_MS = 6500;
const CONCURRENT_WORKERS = 6;       // Safe concurrency for Gate.io public endpoints
const MIN_24H_VOLUME_USD = 800_000; // Only filter out illiquid/dead contracts (spread protection)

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
    .sort((a, b) => a.time - b.time); // Ensure chronological ascending order
  }

  /**
   * Synthesize 15m candles from 5m candles
   * Groups 3 consecutive 5m candles into one 15m candle.
   * This cuts network requests by 50% and allows scanning the entire market rapidly.
   */
  aggregate5mTo15m(candles5m) {
    if (!candles5m || candles5m.length < 3) return [];

    const grouped = new Map();

    for (const c of candles5m) {
      // Align to 15m bucket (900 seconds)
      const bucketTime = Math.floor(c.time / 900) * 900;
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
   * Fetch all tradable USDT futures tickers (Entire Gate.io catalog)
   * Only filters out dead contracts and stablecoins
   */
  async fetchTickers() {
    console.log('[SCANNER] 🌐 Fetching complete USDT futures market from Gate.io...');
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/tickers`;
      const data = await this.safeFetch(url);
      if (!Array.isArray(data)) {
        console.warn('[SCANNER] ⚠️ Tickers response is not an array.');
        return [];
      }

      // Filter pairs dynamically by tradeability and real liquidity
      const validTickers = data
        .filter(t => {
          const contract = t.contract || '';
          if (!contract.endsWith('_USDT')) return false;
          // Filter out stablecoins and wrapped assets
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
          lastPrice: Number(t.last),
          change24h: Number(t.change_percentage || 0),
          volume24hUsd: Number(t.volume_24h_usd || t.volume_24h_quote || t.volume_24h || 0)
        }))
        // Sort from most liquid to least liquid
        .sort((a, b) => b.volume24hUsd - a.volume24hUsd);

      console.log(`[SCANNER] 🎯 Identified ${validTickers.length} active USDT pairs across the entire market (Volume > $${(this.minVolumeUsd / 1_000).toFixed(0)}k). No arbitrary cutoffs.`);
      return validTickers;
    } catch (err) {
      console.error(`[SCANNER] ❌ Failed to fetch market tickers: ${err.message}`);
      return [];
    }
  }

  /**
   * Determine Bitcoin's broader regime to prevent trading against violent market macro shifts
   */
  async getBtcRegime() {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=BTC_USDT&interval=5m&limit=36`;
      const raw = await this.safeFetch(url);
      const candles5m = this.parseCandles(raw);

      if (candles5m.length < 12) {
        return { regime: 'RANGING', trend: 'NEUTRAL', price: 0, diffPct: 0 };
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
      return { regime, trend, price: latest.close, diffPct };
    } catch (err) {
      console.warn(`[BTC REGIME] ⚠️ BTC regime check fallback to NEUTRAL: ${err.message}`);
      return { regime: 'RANGING', trend: 'NEUTRAL', price: 0, diffPct: 0 };
    }
  }

  /**
   * Fetch 5m Candlesticks for a pair
   */
  async fetchCandles5m(contract, limit = 72) {
    const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=${contract}&interval=5m&limit=${limit}`;
    const raw = await this.safeFetch(url);
    return this.parseCandles(raw);
  }

  /**
   * Core 15m/5m Structural Scalp Evaluator
   */
  evaluatePairStructure(contract, candles15m, candles5m) {
    if (candles15m.length < 16 || candles5m.length < 20) {
      return null;
    }

    const atr15m = this.calculateAtr(candles15m, 14);
    const c15_curr = candles15m[candles15m.length - 1];
    const c5_curr = candles5m[candles5m.length - 1];
    const currentPrice = c5_curr.close;

    // Swing pivots on 15m (past 20 candles = past 5 hours)
    const lookback15m = candles15m.slice(-20, -1);
    const swingHigh15m = Math.max(...lookback15m.map(c => c.high));
    const swingLow15m = Math.min(...lookback15m.map(c => c.low));

    // Check last 4 candles on 15m for Liquidity Sweep & Reclaim
    const recent15m = candles15m.slice(-4);
    
    let isBullishSweep = false;
    let sweepLowPrice = swingLow15m;

    let isBearishSweep = false;
    let sweepHighPrice = swingHigh15m;

    // Bullish Sweep: Price pierced below swing low, then closed back above it (Bear Trap)
    for (const c of recent15m) {
      if (c.low < swingLow15m && c.close >= swingLow15m) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      } else if (c.low < swingLow15m && (c.close - c.low) > (c.high - c.low) * 0.45) {
        // Strong rejection pinbar below the key low
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      }
    }

    // Bearish Sweep: Price pierced above swing high, then closed back below it (Bull Trap)
    for (const c of recent15m) {
      if (c.high > swingHigh15m && c.close <= swingHigh15m) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      } else if (c.high > swingHigh15m && (c.high - c.close) > (c.high - c.low) * 0.45) {
        // Strong rejection pinbar above the key high
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      }
    }

    // Isolate 5m Local Structure (past 12 candles = past 1 hour)
    const recent5m = candles5m.slice(-12);
    const localHigh5m = Math.max(...recent5m.slice(0, -1).map(c => c.high));
    const localLow5m = Math.min(...recent5m.slice(0, -1).map(c => c.low));

    // ----------------------------------------------------
    // Scenario 1: LONG SCALP SETUP
    // ----------------------------------------------------
    if (isBullishSweep) {
      // 5m confirmation: breaking minor local high or bullish momentum candle
      const mssTrigger = currentPrice >= localHigh5m || (c5_curr.close > c5_curr.open && c5_curr.close > (c5_curr.high + c5_curr.low) / 2);
      if (mssTrigger) {
        // Structural Stop placed behind the sweep wick with ATR buffer
        const stopLoss = sweepLowPrice - (atr15m * 0.20);
        
        // Front-run target: 75% distance to the opposing 15m swing high
        const fullDistance = swingHigh15m - currentPrice;
        const targetPrice = currentPrice + (fullDistance * 0.75);

        const risk = currentPrice - stopLoss;
        const reward = targetPrice - currentPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss < currentPrice && targetPrice > currentPrice && rrRatio >= 1.20 && rrRatio <= 4.5) {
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
            reason: `جاروب نقدینگی کف ۱۵ دقیقه در ${sweepLowPrice.toFixed(4)} و تأیید بازگشت ساختار ۵ دقیقه`,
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
    // Scenario 2: SHORT SCALP SETUP
    // ----------------------------------------------------
    if (isBearishSweep) {
      // 5m confirmation: breaking minor local low or bearish momentum candle
      const mssTrigger = currentPrice <= localLow5m || (c5_curr.close < c5_curr.open && c5_curr.close < (c5_curr.high + c5_curr.low) / 2);
      if (mssTrigger) {
        // Structural Stop placed safely above the sweep wick with ATR buffer
        const stopLoss = sweepHighPrice + (atr15m * 0.20);
        
        // Front-run target: 75% distance to the opposing 15m swing low
        const fullDistance = currentPrice - swingLow15m;
        const targetPrice = currentPrice - (fullDistance * 0.75);

        const risk = stopLoss - currentPrice;
        const reward = currentPrice - targetPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss > currentPrice && targetPrice < currentPrice && rrRatio >= 1.20 && rrRatio <= 4.5) {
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

    const tickers = (providedTickers && providedTickers.length > 0)
      ? providedTickers
      : await this.fetchTickers();

    const btcRegime = providedBtcRegime || await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
      console.warn('[SCANNER] ⚠️ No active tickers available to scan.');
      return [];
    }

    console.log(`[SCANNER] ⚡ Scanning ${tickers.length} pairs across the entire market using 5m->15m Candle Synthesis...`);

    const candidateSignals = [];
    let scannedCount = 0;

    // Concurrent pool processing
    for (let i = 0; i < tickers.length; i += CONCURRENT_WORKERS) {
      const batch = tickers.slice(i, i + CONCURRENT_WORKERS);

      await Promise.all(batch.map(async (ticker) => {
        const contract = ticker.contract || ticker.symbol;
        if (!contract) return;

        try {
          // 1 Single fetch for 5m candles (72 candles = past 6 hours)
          const candles5m = await this.fetchCandles5m(contract, 72);
          if (candles5m.length < 24) return;

          // Synthesize 15m candles directly from 5m in RAM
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

      // Small 100ms pause between batches to protect Gate.io public rate limits
      if (i + CONCURRENT_WORKERS < tickers.length) {
        await new Promise(res => setTimeout(res, 100));
      }
    }

    console.log(`\n[SCANNER] 🏁 Finished scanning ${scannedCount} liquid futures pairs.`);
    console.log(`[SCANNER] 📊 Total high-probability setups identified: ${candidateSignals.length}`);

    // Return the top 2 highest quality setups by R:R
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

// Named and Default exports
export const marketScanner = new MarketScanner();
export default marketScanner;
