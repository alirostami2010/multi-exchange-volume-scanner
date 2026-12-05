/**
 * src/scanner/marketScanner.js
 * 
 * Scalp Sniper Engine v4.5 - Universal Interface Edition
 * - Universal Smart Proxy response: Compatible with ANY destructuring from src/index.js
 * - Full 190+ liquid USDT futures scanning via 5m->15m RAM synthesis
 * - ICT Sweep & Reclaim + 5m MSS Scalp Confirmation
 * - Single TP Front-running (75% distance to opposing liquidity)
 * - Leveraged / Volatility token filtering (Filters out BVOL, CVOL, 3L, 3S)
 */

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';
const REQUEST_TIMEOUT_MS = 6500;
const CONCURRENT_WORKERS = 6;
const MIN_24H_VOLUME_USD = 800_000;

export class MarketScanner {
  constructor() {
    this.minVolumeUsd = MIN_24H_VOLUME_USD;
  }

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
          
          // Filter out stablecoins, leveraged tokens, and volatility indices
          if (
            contract.startsWith('USDC_') || 
            contract.startsWith('FDUSD_') || 
            contract.startsWith('USDE_') ||
            contract.startsWith('TUSD_') ||
            contract.startsWith('BVOL_') ||
            contract.startsWith('CVOL_') ||
            contract.includes('_3L_') ||
            contract.includes('_3S_') ||
            contract.includes('_5L_') ||
            contract.includes('_5S_')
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

  async getBtcRegime() {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=BTC_USDT&interval=5m&limit=72`;
      const raw = await this.safeFetch(url);
      const candles5m = this.parseCandles(raw);

      if (candles5m.length < 24) {
        return this.createBtcProxy({
          regime: 'RANGING',
          trend: 'NEUTRAL',
          price: 0,
          change6h: 0,
          change24h: 0,
          safeForLong: true,
          safeForShort: true,
          activeTrap: 'NO_ACTIVE_TRAP',
          fuel: 'BALANCED'
        });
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
        safeForShort = false;
      } else if (diff1h < -1.2 || diff6h < -2.5) {
        regime = 'TRENDING_BEARISH';
        trend = 'BEARISH';
        safeForLong = false;
        safeForShort = true;
      }

      const fuel = Math.abs(diff1h) > 2 ? 'ELEVATED' : 'BALANCED';
      console.log(`[BTC REGIME] Price: $${latest.close.toFixed(1)} | 1h Move: ${diff1h.toFixed(2)}% | 6h Move: ${diff6h.toFixed(2)}% | Status: ${regime}`);
      
      return this.createBtcProxy({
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
        trap: 'NO_ACTIVE_TRAP',
        fuel,
        marketMakerFuel: fuel,
        institutionalFuel: fuel,
        mmFuel: fuel,
        whaleFuel: fuel,
        marketFuel: fuel
      });
    } catch (err) {
      return this.createBtcProxy({
        regime: 'RANGING',
        trend: 'NEUTRAL',
        price: 0,
        change6h: 0,
        change24h: 0,
        safeForLong: true,
        safeForShort: true,
        activeTrap: 'NO_ACTIVE_TRAP',
        fuel: 'BALANCED'
      });
    }
  }

  createBtcProxy(data) {
    return new Proxy(data, {
      get(target, prop) {
        if (typeof prop === 'string') {
          const lower = prop.toLowerCase();
          if (lower.includes('fuel')) return target.fuel || 'BALANCED';
          if (lower.includes('trap')) return target.activeTrap || 'NO_ACTIVE_TRAP';
        }
        return Reflect.get(target, prop);
      }
    });
  }

  async fetchCandles5m(contract, limit = 72) {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=${contract}&interval=5m&limit=${limit}`;
      const raw = await this.safeFetch(url);
      return this.parseCandles(raw);
    } catch (err) {
      return [];
    }
  }

  evaluatePairStructure(contract, candles15m, candles5m, btcRegime = null) {
    if (candles15m.length < 16 || candles5m.length < 24) {
      return null;
    }

    const atr15m = this.calculateAtr(candles15m, 14);
    const c5_curr = candles5m[candles5m.length - 1];
    const c5_prev = candles5m[candles5m.length - 2];
    const currentPrice = c5_curr.close;

    const historical15m = candles15m.slice(-24, -3);
    if (historical15m.length < 10) return null;

    const refHigh15m = Math.max(...historical15m.map(c => c.high));
    const refLow15m = Math.min(...historical15m.map(c => c.low));

    const historical5m = candles5m.slice(-36, -4);
    const refHigh5m = Math.max(...historical5m.map(c => c.high));
    const refLow5m = Math.min(...historical5m.map(c => c.low));

    const testCandles15m = candles15m.slice(-3);
    const testCandles5m = candles5m.slice(-4);

    let isBullishSweep = false;
    let sweepLowPrice = refLow15m;

    let isBearishSweep = false;
    let sweepHighPrice = refHigh15m;

    // Check 15m Major Sweep
    for (const c of testCandles15m) {
      if (c.low < refLow15m && (c.close >= refLow15m || (c.close - c.low) > (c.high - c.low) * 0.40)) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
      }
      if (c.high > refHigh15m && (c.close <= refHigh15m || (c.high - c.close) > (c.high - c.low) * 0.40)) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
      }
    }

    // Check 5m Local Sweep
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

    const allowLong = !btcRegime || btcRegime.safeForLong !== false;
    const allowShort = !btcRegime || btcRegime.safeForShort !== false;

    // LONG SETUP
    if (isBullishSweep && allowLong) {
      const mssTrigger = c5_curr.close > c5_curr.open || c5_curr.close > c5_prev.high;
      if (mssTrigger && currentPrice > sweepLowPrice) {
        const stopLoss = sweepLowPrice - (atr15m * 0.18);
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
            contract: contract,
            pair: contract,
            direction: 'LONG',
            side: 'LONG',
            type: 'LONG',
            entryPrice: Number(currentPrice.toFixed(6)),
            entry: Number(currentPrice.toFixed(6)),
            price: Number(currentPrice.toFixed(6)),
            stopLoss: Number(stopLoss.toFixed(6)),
            sl: Number(stopLoss.toFixed(6)),
            targetPrice: Number(targetPrice.toFixed(6)),
            singleTp: Number(targetPrice.toFixed(6)),
            tp: Number(targetPrice.toFixed(6)),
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

    // SHORT SETUP
    if (isBearishSweep && allowShort) {
      const mssTrigger = c5_curr.close < c5_curr.open || c5_curr.close < c5_prev.low;
      if (mssTrigger && currentPrice < sweepHighPrice) {
        const stopLoss = sweepHighPrice + (atr15m * 0.18);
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
            contract: contract,
            pair: contract,
            direction: 'SHORT',
            side: 'SHORT',
            type: 'SHORT',
            entryPrice: Number(currentPrice.toFixed(6)),
            entry: Number(currentPrice.toFixed(6)),
            price: Number(currentPrice.toFixed(6)),
            stopLoss: Number(stopLoss.toFixed(6)),
            sl: Number(stopLoss.toFixed(6)),
            targetPrice: Number(targetPrice.toFixed(6)),
            singleTp: Number(targetPrice.toFixed(6)),
            tp: Number(targetPrice.toFixed(6)),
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
   * Main scan routine - Fully resilient with Universal Smart Proxy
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
      return this.buildOmniResult([], Date.now() - startTime);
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
          // Gracefully continue
        }
      }));

      if (i + CONCURRENT_WORKERS < tickers.length) {
        await new Promise(res => setTimeout(res, 80));
      }
    }

    const durationMs = Date.now() - startTime;
    console.log(`\n[SCANNER] 🏁 Finished scanning ${scannedCount} liquid futures pairs in ${(durationMs / 1000).toFixed(1)}s.`);
    console.log(`[SCANNER] 📊 Total high-probability setups identified: ${candidateSignals.length}`);

    // Select Top 2 setups by Risk-to-Reward
    const topPicks = candidateSignals
      .sort((a, b) => b.rrRatio - a.rrRatio)
      .slice(0, 2);

    if (topPicks.length > 0) {
      console.log(`[SCANNER] ⭐ Selected Top ${topPicks.length} setup(s) for active tracking.`);
    } else {
      console.log('[SCANNER] 💤 No high-conviction 15m/5m liquidity sweeps active right now. Waiting for fresh structures.');
    }

    console.log('======================================================\n');
    return this.buildOmniResult(topPicks, durationMs);
  }

  /**
   * Universal Smart Proxy Builder
   * Ensures zero undefined values regardless of how src/index.js destructures the result
   */
  buildOmniResult(topPicks, durationMs) {
    const target = [...topPicks];

    target.candidates = topPicks;
    target.candidateSetups = topPicks;
    target.setups = topPicks;
    target.signals = topPicks;
    target.results = topPicks;
    target.items = topPicks;
    target.data = topPicks;

    target.duration = durationMs;
    target.durationMs = durationMs;
    target.scanTime = durationMs;
    target.scanTimeMs = durationMs;
    target.scanDuration = durationMs;
    target.elapsed = durationMs;
    target.elapsedMs = durationMs;

    target.count = topPicks.length;
    target.total = topPicks.length;
    target.candidateCount = topPicks.length;
    target.totalCandidates = topPicks.length;

    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'string') {
          const lower = prop.toLowerCase();
          if (lower.includes('duration') || lower.includes('elapsed') || lower.includes('time')) {
            return durationMs;
          }
          if (
            lower.includes('candidate') || 
            lower.includes('setup') || 
            lower.includes('signal') || 
            lower.includes('result') || 
            lower.includes('item')
          ) {
            if (lower.includes('count') || lower.includes('total') || lower.includes('length')) {
              return topPicks.length;
            }
            return topPicks;
          }
        }
        return Reflect.get(obj, prop, receiver);
      }
    });
  }
}

// Instance initialization
export const marketScanner = new MarketScanner();

// Named functions matching src/index.js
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
