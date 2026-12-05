/**
 * src/scanner/marketScanner.js
 * 
 * Scalp Sniper Engine v4.0 - Full Institutional Market Coverage
 * - Zero overlap pivot & liquidity sweep engine
 * - 15m Liquidity Sweep & Reclaim + 5m MSS confirmation
 * - Single TP Front-running (75% distance to opposing liquidity)
 * - Safe for LONG / Safe for SHORT permissions based on BTC Macro Flow
 * - Fully compatible with src/index.js execution pipeline
 */

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';
const REQUEST_TIMEOUT_MS = 6500;
const CONCURRENT_WORKERS = 6;
const MIN_24H_VOLUME_USD = 800_000;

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
   * Parse candlestick data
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
    .sort((a, b) => a.time - b.time);
  }

  /**
   * Synthesize 15m candles from 5m candles in RAM
   */
  aggregate5mTo15m(candles5m) {
    if (!candles5m || candles5m.length < 3) return [];

    const grouped = new Map();

    for (const c of candles5m) {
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
   * Calculate ATR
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
   * Fetch all tradable USDT futures contracts
   */
  async fetchTickers() {
    console.log('[SCANNER] 🌐 Fetching complete USDT futures catalog from Gate.io...');
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/tickers`;
      const data = await this.safeFetch(url);
      if (!Array.isArray(data)) return [];

      const validTickers = data
        .filter(t => {
          const contract = t.contract || '';
          if (!contract.endsWith('_USDT')) return false;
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
   * Determine Bitcoin's broader regime and directional safety permissions
   */
  async getBtcRegime() {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=BTC_USDT&interval=5m&limit=72`;
      const raw = await this.safeFetch(url);
      const candles5m = this.parseCandles(raw);

      if (candles5m.length < 24) {
        return {
          regime: 'RANGING',
          trend: 'NEUTRAL',
          price: 0,
          change6h: 0,
          change24h: 0,
          safeForLong: true,
          safeForShort: true,
          activeTrap: 'NO_ACTIVE_TRAP',
          marketMakerFuel: 'NORMAL'
        };
      }

      const latest = candles5m[candles5m.length - 1];
      const past6h = candles5m[0];
      const diff6h = ((latest.close - past6h.close) / past6h.close) * 100;

      const past1h = candles5m[candles5m.length - 12];
      const diff1h = ((latest.close - past1h.close) / past1h.close) * 100;

      let regime = 'RANGING';
      let trend = 'NEUTRAL';
      let safeForLong = true;
      let safeForShort = true;

      if (diff1h > 1.2 || diff6h > 2.5) {
        regime = 'TRENDING_BULLISH';
        trend = 'BULLISH';
        safeForLong = true;
        safeForShort = false; // Guard against shorting strong parabolic pumps
      } else if (diff1h < -1.2 || diff6h < -2.5) {
        regime = 'TRENDING_BEARISH';
        trend = 'BEARISH';
        safeForLong = false; // Guard against catching falling knives
        safeForShort = true;
      }

      console.log(`[BTC REGIME] Price: $${latest.close.toFixed(1)} | 1h Move: ${diff1h.toFixed(2)}% | 6h Move: ${diff6h.toFixed(2)}% | Status: ${regime}`);
      
      return {
        regime,
        trend,
        price: latest.close,
        change6h: Number(diff6h.toFixed(2)),
        change24h: Number(diff6h.toFixed(2)),
        diffPct: Number(diff1h.toFixed(2)),
        safeForLong,
        safeForShort,
        isLongSafe: safeForLong,
        isShortSafe: safeForShort,
        activeTrap: 'NO_ACTIVE_TRAP',
        marketMakerFuel: Math.abs(diff1h) > 2 ? 'ELEVATED' : 'BALANCED'
      };
    } catch (err) {
      return {
        regime: 'RANGING',
        trend: 'NEUTRAL',
        price: 0,
        change6h: 0,
        change24h: 0,
        safeForLong: true,
        safeForShort: true,
        isLongSafe: true,
        isShortSafe: true,
        activeTrap: 'NO_ACTIVE_TRAP',
        marketMakerFuel: 'NORMAL'
      };
    }
  }

  /**
   * Fetch 5m Candlesticks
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
   * Robust Structural Scalp Evaluator
   * Eliminates historical/recent candle overlap
   */
  evaluatePairStructure(contract, candles15m, candles5m, btcRegime = null) {
    if (candles15m.length < 16 || candles5m.length < 24) {
      return null;
    }

    const atr15m = this.calculateAtr(candles15m, 14);
    const c5_curr = candles5m[candles5m.length - 1];
    const c5_prev = candles5m[candles5m.length - 2];
    const currentPrice = c5_curr.close;

    // 1. Separate Historical Reference (Candles -24 to -3) from Sweep Test Zone (Last 3 candles)
    const historical15m = candles15m.slice(-24, -3);
    if (historical15m.length < 10) return null;

    const refHigh15m = Math.max(...historical15m.map(c => c.high));
    const refLow15m = Math.min(...historical15m.map(c => c.low));

    // Also extract local 5m reference levels (past 36 to 4 candles)
    const historical5m = candles5m.slice(-36, -4);
    const refHigh5m = Math.max(...historical5m.map(c => c.high));
    const refLow5m = Math.min(...historical5m.map(c => c.low));

    const testCandles15m = candles15m.slice(-3);
    const testCandles5m = candles5m.slice(-4);

    let isBullishSweep = false;
    let sweepLowPrice = refLow15m;

    let isBearishSweep = false;
    let sweepHighPrice = refHigh15m;

    // --- CHECK 1: 15m Major Liquidity Sweep ---
    for (const c of testCandles15m) {
      // Pierced below historical low and reclaimed/rejected
      if (c.low < refLow15m && (c.close >= refLow15m || (c.close - c.low) > (c.high - c.low) * 0.40)) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      }
      // Pierced above historical high and rejected
      if (c.high > refHigh15m && (c.close <= refHigh15m || (c.high - c.close) > (c.high - c.low) * 0.40)) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      }
    }

    // --- CHECK 2: 5m Intraday Session Sweep (If 15m extreme not triggered) ---
    if (!isBullishSweep && !isBearishSweep) {
      for (const c of testCandles5m) {
        if (c.low < refLow5m && (c.close >= refLow5m || (c.close - c.low) > (c.high - c.low) * 0.45)) {
          isBullishSweep = true;
          sweepLowPrice = Math.min(refLow5m, c.low);
        }
        if (c.high > refHigh5m && (c.close <= refHigh5m || (c.high - c.close) > (c.high - c.low) * 0.45)) {
          isBearishSweep = true;
          sweepHighPrice = Math.max(refHigh5m, c.high);
        }
      }
    }

    // Check BTC Regime alignment
    const allowLong = !btcRegime || btcRegime.safeForLong !== false;
    const allowShort = !btcRegime || btcRegime.safeForShort !== false;

    // ----------------------------------------------------
    // Scenario 1: LONG SCALP EXECUTION
    // ----------------------------------------------------
    if (isBullishSweep && allowLong) {
      // 5m Confirmation: Green expansion candle or break of previous 5m high
      const mssTrigger = c5_curr.close > c5_curr.open || c5_curr.close > c5_prev.high;
      if (mssTrigger && currentPrice > sweepLowPrice) {
        // Stop loss: Structural stop safely behind sweep wick
        const stopLoss = sweepLowPrice - (atr15m * 0.18);

        // Single Target: 75% front-run towards opposing liquidity
        const targetReference = Math.max(refHigh15m, refHigh5m);
        const fullDistance = targetReference - currentPrice;
        const targetPrice = currentPrice + (fullDistance * 0.75);

        const risk = currentPrice - stopLoss;
        const reward = targetPrice - currentPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss < currentPrice && targetPrice > currentPrice && rrRatio >= 1.15 && rrRatio <= 4.5) {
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
            strategy: 'ICT Liquidity Sweep & Reclaim',
            reason: `جاروب نقدینگی کف و ریجکت کندلی در ${sweepLowPrice.toFixed(4)} همراه با بازیابی ساختار ۵ دقیقه`,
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
    // Scenario 2: SHORT SCALP EXECUTION
    // ----------------------------------------------------
    if (isBearishSweep && allowShort) {
      // 5m Confirmation: Red expansion candle or break of previous 5m low
      const mssTrigger = c5_curr.close < c5_curr.open || c5_curr.close < c5_prev.low;
      if (mssTrigger && currentPrice < sweepHighPrice) {
        // Stop loss: Structural stop safely above sweep wick
        const stopLoss = sweepHighPrice + (atr15m * 0.18);

        // Single Target: 75% front-run towards opposing liquidity
        const targetReference = Math.min(refLow15m, refLow5m);
        const fullDistance = currentPrice - targetReference;
        const targetPrice = currentPrice - (fullDistance * 0.75);

        const risk = stopLoss - currentPrice;
        const reward = currentPrice - targetPrice;
        const rrRatio = risk > 0 ? reward / risk : 0;

        if (stopLoss > currentPrice && targetPrice < currentPrice && rrRatio >= 1.15 && rrRatio <= 4.5) {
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
            strategy: 'ICT Liquidity Sweep & MSS',
            reason: `شکار نقدینگی سقف و پس‌زدگی قیمت در ${sweepHighPrice.toFixed(4)} و تغییر ساختار ۵ دقیقه به نزولی`,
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
    const startTime = Date.now();
    console.log('\n======================================================');
    console.log('🚀 [SCANNER] Starting Full Market Scalp Sniper Scan');
    console.log('======================================================');

    const tickers = (providedTickers && Array.isArray(providedTickers) && providedTickers.length > 0)
      ? providedTickers
      : await this.fetchTickers();

    const btcRegime = providedBtcRegime || await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
      console.warn('[SCANNER] ⚠️ No active tickers available to scan.');
      const emptyResult = [];
      emptyResult.candidates = [];
      emptyResult.durationMs = Date.now() - startTime;
      return emptyResult;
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

          const signal = this.evaluatePairStructure(contract, candles15m, candles5m, btcRegime);

          if (signal) {
            console.log(`[SETUP FOUND] 🔥 ${signal.symbol} | ${signal.direction} | Entry: ${signal.entryPrice} | SL: ${signal.stopLoss} | TP: ${signal.targetPrice} | R:R: ${signal.rrRatio}`);
            candidateSignals.push(signal);
          }
        } catch (err) {
          // Continue gracefully
        }
      }));

      if (i + CONCURRENT_WORKERS < tickers.length) {
        await new Promise(res => setTimeout(res, 80));
      }
    }

    const durationMs = Date.now() - startTime;
    console.log(`\n[SCANNER] 🏁 Finished scanning ${scannedCount} liquid futures pairs in ${(durationMs / 1000).toFixed(1)}s.`);
    console.log(`[SCANNER] 📊 Total high-probability setups identified: ${candidateSignals.length}`);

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

    // Dual-Compatibility: Operates as Array and Object for index.js
    topPicks.candidates = topPicks;
    topPicks.durationMs = durationMs;
    topPicks.scanTimeMs = durationMs;

    return topPicks;
  }
}

// Instance initialization
export const marketScanner = new MarketScanner();

// Direct Named functions for src/index.js line 10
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

export default marketScanner;
