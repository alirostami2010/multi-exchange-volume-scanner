/**
 * src/scanner/marketScanner.js
 * 
 * Scalp Sniper Engine v3.0 (15m Context + 5m Structural Trigger)
 * - Controlled concurrency to respect Gate.io Public API rate limits
 * - Human-like ICT Sweep & Reclaim detection across the last 1-4 candles
 * - 5m Market Structure Shift (MSS) entry trigger
 * - Front-running Target (75% distance to opposing major level)
 * - Native fetch with timeouts and comprehensive terminal diagnostics
 */

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';
const REQUEST_TIMEOUT_MS = 6000;
const BATCH_SIZE = 4;
const BATCH_PAUSE_MS = 250;

export class MarketScanner {
  constructor() {
    this.minVolumeUsd = 1_500_000; // Minimum 24h USD volume ($1.5M)
    this.maxCoinsToScan = 30;       // Focused top liquid futures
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
    }).filter(c => c.close > 0 && !isNaN(c.close));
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
   * Fetch all tradable USDT futures tickers and rank by volume
   */
  async fetchTickers() {
    console.log('[SCANNER] 🌐 Fetching USDT futures tickers from Gate.io...');
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/tickers`;
      const data = await this.safeFetch(url);
      if (!Array.isArray(data)) {
        console.warn('[SCANNER] ⚠️ Tickers response is not an array.');
        return [];
      }

      // Filter and rank liquid pairs
      const validTickers = data
        .filter(t => {
          const contract = t.contract || '';
          if (!contract.endsWith('_USDT')) return false;
          // Filter out stablecoin pairs
          if (contract.startsWith('USDC_') || contract.startsWith('FDUSD_') || contract.startsWith('USDE_')) return false;
          const volUsd = Number(t.volume_24h_usd || t.volume_24h_quote || t.volume_24h || 0);
          return volUsd >= this.minVolumeUsd;
        })
        .map(t => ({
          contract: t.contract,
          lastPrice: Number(t.last),
          change24h: Number(t.change_percentage || 0),
          volume24hUsd: Number(t.volume_24h_usd || t.volume_24h_quote || t.volume_24h || 0)
        }))
        .sort((a, b) => b.volume24hUsd - a.volume24hUsd)
        .slice(0, this.maxCoinsToScan);

      console.log(`[SCANNER] 🎯 Selected ${validTickers.length} top liquid futures pairs (Vol > $${(this.minVolumeUsd / 1_000_000).toFixed(1)}M).`);
      return validTickers;
    } catch (err) {
      console.error(`[SCANNER] ❌ Failed to fetch tickers: ${err.message}`);
      return [];
    }
  }

  /**
   * Determine Bitcoin's broader regime to prevent trading against severe market trends
   */
  async getBtcRegime() {
    console.log('[SCANNER] ₿ Evaluating Bitcoin market regime...');
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=BTC_USDT&interval=15m&limit=30`;
      const raw = await this.safeFetch(url);
      const candles = this.parseCandles(raw);

      if (candles.length < 15) {
        return { regime: 'RANGING', trend: 'NEUTRAL', price: 0, change24h: 0 };
      }

      const latest = candles[candles.length - 1];
      const past = candles[candles.length - 12]; // ~3 hours ago
      const diffPct = ((latest.close - past.close) / past.close) * 100;

      let regime = 'RANGING';
      let trend = 'NEUTRAL';

      if (diffPct > 0.8) {
        regime = 'TRENDING_BULLISH';
        trend = 'BULLISH';
      } else if (diffPct < -0.8) {
        regime = 'TRENDING_BEARISH';
        trend = 'BEARISH';
      }

      console.log(`[BTC REGIME] Price: $${latest.close.toFixed(1)} | 3h Shift: ${diffPct.toFixed(2)}% | Status: ${regime}`);
      return { regime, trend, price: latest.close, diffPct };
    } catch (err) {
      console.warn(`[BTC REGIME] ⚠️ Could not fetch BTC candles, continuing with NEUTRAL regime: ${err.message}`);
      return { regime: 'RANGING', trend: 'NEUTRAL', price: 0, diffPct: 0 };
    }
  }

  /**
   * Fetch candlesticks for a specific pair and interval
   */
  async fetchCandles(contract, interval, limit = 40) {
    const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=${contract}&interval=${interval}&limit=${limit}`;
    const raw = await this.safeFetch(url);
    return this.parseCandles(raw);
  }

  /**
   * Core 15m/5m Structural Scalp Evaluator
   */
  evaluatePairStructure(contract, candles15m, candles5m) {
    if (candles15m.length < 25 || candles5m.length < 20) {
      return null;
    }

    const atr15m = this.calculateAtr(candles15m, 14);
    const atr5m = this.calculateAtr(candles5m, 14);

    const c15_curr = candles15m[candles15m.length - 1];
    const c5_curr = candles5m[candles5m.length - 1];
    const currentPrice = c5_curr.close;

    // Isolate swing pivots on 15m (past 24 candles = past 6 hours)
    const lookback15m = candles15m.slice(-24, -1);
    const swingHigh15m = Math.max(...lookback15m.map(c => c.high));
    const swingLow15m = Math.min(...lookback15m.map(c => c.low));

    // Check the last 4 candles on 15m for Liquidity Sweep & Reclaim
    const recent15m = candles15m.slice(-4);
    
    let isBullishSweep = false;
    let sweepLowPrice = swingLow15m;

    let isBearishSweep = false;
    let sweepHighPrice = swingHigh15m;

    // Bullish Sweep: Price pierced below swing low, but closed back above it
    for (const c of recent15m) {
      if (c.low < swingLow15m && c.close > swingLow15m) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      } else if (c.low < swingLow15m && (c.close - c.low) > (c.high - c.low) * 0.5) {
        // Strong rejection pinbar below the key low
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      }
    }

    // Bearish Sweep: Price pierced above swing high, but closed back below it
    for (const c of recent15m) {
      if (c.high > swingHigh15m && c.close < swingHigh15m) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      } else if (c.high > swingHigh15m && (c.high - c.close) > (c.high - c.low) * 0.5) {
        // Strong rejection pinbar above the key high
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      }
    }

    // Isolate 5m Structure (past 12 candles = past 1 hour)
    const recent5m = candles5m.slice(-12);
    const localHigh5m = Math.max(...recent5m.slice(0, -1).map(c => c.high));
    const localLow5m = Math.min(...recent5m.slice(0, -1).map(c => c.low));

    // ----------------------------------------------------
    // Scenario 1: LONG SCALP SETUP
    // ----------------------------------------------------
    if (isBullishSweep) {
      // 5m confirmation: current price breaking above local 5m minor resistance or expanding
      const mssTrigger = currentPrice >= localHigh5m || c5_curr.close > c5_curr.open;
      if (mssTrigger) {
        // Stop loss: Structural, safely placed behind the sweep wick with ATR padding
        const stopLoss = sweepLowPrice - (atr15m * 0.25);
        
        // Single Scalp Target: 75% front-run to the opposing swing high
        const fullDistance = swingHigh15m - currentPrice;
        const targetPrice = currentPrice + (fullDistance * 0.75);

        // Sanity & RR calculations
        const risk = currentPrice - stopLoss;
        const reward = targetPrice - currentPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss < currentPrice && targetPrice > currentPrice && rrRatio >= 1.25 && rrRatio <= 4.0) {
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
      // 5m confirmation: current price breaking below local 5m minor support or expanding down
      const mssTrigger = currentPrice <= localLow5m || c5_curr.close < c5_curr.open;
      if (mssTrigger) {
        // Stop loss: Structural, safely placed above the sweep wick with ATR padding
        const stopLoss = sweepHighPrice + (atr15m * 0.25);
        
        // Single Scalp Target: 75% front-run to the opposing swing low
        const fullDistance = currentPrice - swingLow15m;
        const targetPrice = currentPrice - (fullDistance * 0.75);

        // Sanity & RR calculations
        const risk = stopLoss - currentPrice;
        const reward = currentPrice - targetPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss > currentPrice && targetPrice < currentPrice && rrRatio >= 1.25 && rrRatio <= 4.0) {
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
            reason: `شکار نقدینگی سقف ۱۵ دقیقه در ${sweepHighPrice.toFixed(4)} و ریزش ممنتوم در ساختار ۵ دقیقه`,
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
   * Main scan routine - Fully compatible with index.js
   * Supports: scanMarket(tickers, btcRegime) OR scanMarket()
   */
  async scanMarket(providedTickers = null, providedBtcRegime = null) {
    console.log('\n======================================================');
    console.log('🚀 [SCANNER] Starting 15m/5m Scalp Sniper Scan Session');
    console.log('======================================================');

    const tickers = (providedTickers && providedTickers.length > 0)
      ? providedTickers
      : await this.fetchTickers();

    const btcRegime = providedBtcRegime || await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
      console.warn('[SCANNER] ⚠️ No active tickers available to scan.');
      return [];
    }

    const candidateSignals = [];
    let scannedCount = 0;

    // Scan in controlled batches to prevent HTTP 429 rate limit drops
    for (let i = 0; i < tickers.length; i += BATCH_SIZE) {
      const batch = tickers.slice(i, i + BATCH_SIZE);

      await Promise.all(batch.map(async (ticker) => {
        const contract = ticker.contract || ticker.symbol;
        if (!contract) return;

        scannedCount++;
        try {
          // Fetch both 15m context and 5m trigger candles
          const [candles15m, candles5m] = await Promise.all([
            this.fetchCandles(contract, '15m', 35),
            this.fetchCandles(contract, '5m', 30)
          ]);

          if (candles15m.length < 20 || candles5m.length < 15) {
            return;
          }

          const signal = this.evaluatePairStructure(contract, candles15m, candles5m);

          if (signal) {
            console.log(`[SETUP FOUND] 🔥 ${signal.symbol} | Direction: ${signal.direction} | Entry: ${signal.entryPrice} | SL: ${signal.stopLoss} | TP: ${signal.targetPrice} | R:R: ${signal.rrRatio}`);
            candidateSignals.push(signal);
          }
        } catch (err) {
          // Non-blocking catch to ensure scanner continues across all pairs
          // console.debug(`[SCAN DEBUG] Skipped ${contract}: ${err.message}`);
        }
      }));

      // Rate limit safety pause between batches
      if (i + BATCH_SIZE < tickers.length) {
        await new Promise(res => setTimeout(res, BATCH_PAUSE_MS));
      }
    }

    console.log(`\n[SCANNER] 🏁 Scan finished. Analyzed ${scannedCount} futures contracts.`);
    console.log(`[SCANNER] 📊 Total high-probability setups identified: ${candidateSignals.length}`);

    // Return the top 2 highest quality setups based on Risk-to-Reward
    const topPicks = candidateSignals
      .sort((a, b) => b.rrRatio - a.rrRatio)
      .slice(0, 2);

    if (topPicks.length > 0) {
      console.log(`[SCANNER] ⭐ Selected Top ${topPicks.length} setup(s) for tracking.`);
    } else {
      console.log('[SCANNER] 💤 No high-conviction 15m/5m liquidity sweeps found in this run. Waiting for fresh structures.');
    }

    console.log('======================================================\n');
    return topPicks;
  }
}

// Export both Named and Default to guarantee zero import mismatches
export const marketScanner = new MarketScanner();
export default marketScanner;
