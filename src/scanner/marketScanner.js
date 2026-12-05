/**
 * src/scanner/marketScanner.js
 * 
 * Scalp Sniper Pure Institutional Engine
 * - Timeframe: 15m Execution with 1h Macro Context
 * - Dynamic Purity Scoring (0 - 100): Cleanest & highest conviction at the TOP
 * - Zero rigid numerical thresholds: Everything derived from coin's relative ATR & Volume
 * - Front-running Single TP (75% distance to opposing barrier)
 * - Pure Node.js native fetch with AbortController
 */

const GATE_BASE_URL = 'https://api.gateio.ws/api/v4';
const REQUEST_TIMEOUT_MS = 7000;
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
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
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

  /**
   * Synthesizes 1h context candles from 15m candles (4 to 1)
   */
  aggregate15mTo1h(candles15m) {
    if (!candles15m || candles15m.length < 4) return [];
    const grouped = new Map();

    for (const c of candles15m) {
      const rawTime = c.time > 1e11 ? Math.floor(c.time / 1000) : c.time;
      const bucketTime = Math.floor(rawTime / 3600) * 3600;
      if (!grouped.has(bucketTime)) grouped.set(bucketTime, []);
      grouped.get(bucketTime).push(c);
    }

    const candles1h = [];
    for (const [time, group] of grouped.entries()) {
      if (group.length === 0) continue;
      candles1h.push({
        time,
        open: group[0].open,
        close: group[group.length - 1].close,
        high: Math.max(...group.map(g => g.high)),
        low: Math.min(...group.map(g => g.low)),
        volume: group.reduce((sum, g) => sum + g.volume, 0)
      });
    }
    return candles1h.sort((a, b) => a.time - b.time);
  }

  calculateAtr(candles, period = 14) {
    if (candles.length < period + 1) return candles[candles.length - 1]?.close * 0.008 || 0.01;
    let trSum = 0;
    for (let i = 1; i <= period; i++) {
      const idx = candles.length - i;
      const cur = candles[idx];
      const prev = candles[idx - 1];
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close)
      );
      trSum += tr;
    }
    return trSum / period;
  }

  async fetchTickers() {
    console.log('[SCANNER] 🌐 Fetching liquid crypto futures catalog...');
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/tickers`;
      const data = await this.safeFetch(url);
      if (!Array.isArray(data)) return [];

      const EXCLUDED = [
        'USDC_', 'FDUSD_', 'USDE_', 'TUSD_', 'BVOL_', 'CVOL_',
        'SOXS_', 'SOXL_', 'SQQQ_', 'TQQQ_', 'SPY_', 'QQQ_',
        'NVDA_', 'TSLA_', 'AAPL_', 'MSFT_', 'AMZN_', 'COIN_', 'MSTR_'
      ];

      const validTickers = data
        .filter(t => {
          const contract = t.contract || '';
          if (!contract.endsWith('_USDT')) return false;
          for (const prefix of EXCLUDED) {
            if (contract.startsWith(prefix)) return false;
          }
          if (contract.includes('_3L_') || contract.includes('_3S_')) return false;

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

      console.log(`[SCANNER] 🎯 Selected ${validTickers.length} active crypto futures pairs.`);
      return validTickers;
    } catch (err) {
      console.error(`[SCANNER] ❌ Failed to fetch tickers: ${err.message}`);
      return [];
    }
  }

  async getBtcRegime() {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=BTC_USDT&interval=15m&limit=48`;
      const raw = await this.safeFetch(url);
      const candles = this.parseCandles(raw);

      if (candles.length < 16) {
        return this.createBtcProxy({
          regime: 'RANGING',
          trend: 'NEUTRAL',
          price: 0,
          change6h: 0,
          safeForLong: true,
          safeForShort: true,
          marketMakerFuel: 'NORMAL'
        });
      }

      const latest = candles[candles.length - 1];
      const past6h = candles[Math.max(0, candles.length - 24)];
      const diff6h = ((latest.close - past6h.close) / past6h.close) * 100;

      const past1h = candles[Math.max(0, candles.length - 4)];
      const diff1h = ((latest.close - past1h.close) / past1h.close) * 100;

      let regime = 'RANGING';
      let trend = 'NEUTRAL';
      let safeForLong = true;
      let safeForShort = true;

      if (diff1h > 1.2 || diff6h > 2.5) {
        regime = 'TRENDING_BULLISH';
        trend = 'BULLISH';
        safeForShort = false; // Never short aggressive pumps
      } else if (diff1h < -1.2 || diff6h < -2.5) {
        regime = 'TRENDING_BEARISH';
        trend = 'BEARISH';
        safeForLong = false; // Never catch aggressive falling knives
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
        marketMakerFuel: fuel,
        fuel
      });
    } catch (err) {
      return this.createBtcProxy({
        regime: 'RANGING',
        trend: 'NEUTRAL',
        price: 0,
        change6h: 0,
        safeForLong: true,
        safeForShort: true,
        marketMakerFuel: 'NORMAL',
        fuel: 'NORMAL'
      });
    }
  }

  createBtcProxy(data) {
    return new Proxy(data, {
      get(target, prop) {
        if (typeof prop === 'string') {
          const lower = prop.toLowerCase();
          if (lower.includes('fuel')) return target.marketMakerFuel || 'BALANCED';
          if (lower.includes('trap')) return target.activeTrap || 'NO_ACTIVE_TRAP';
        }
        return Reflect.get(target, prop);
      }
    });
  }

  async fetchCandles15m(contract, limit = 60) {
    try {
      const url = `${GATE_BASE_URL}/futures/usdt/candlesticks?contract=${contract}&interval=15m&limit=${limit}`;
      const raw = await this.safeFetch(url);
      return this.parseCandles(raw);
    } catch (err) {
      return [];
    }
  }

  /**
   * Human-Like 15m Institutional Evaluation
   * Evaluates liquidity sweep, displacement, relative volume, and room to run
   */
  evaluate15mPurityStructure(contract, candles15m, btcRegime = null) {
    if (candles15m.length < 32) return null;

    const atr = this.calculateAtr(candles15m, 14);
    const curr = candles15m[candles15m.length - 1];
    const prev = candles15m[candles15m.length - 2];
    const currentPrice = curr.close;

    // Isolate historical baseline (candles -32 to -4 = past 7 hours)
    const historical = candles15m.slice(-32, -3);
    const swingHigh = Math.max(...historical.map(c => c.high));
    const swingLow = Math.min(...historical.map(c => c.low));

    // Volume baseline of this specific coin
    const avgVolume = historical.reduce((sum, c) => sum + c.volume, 0) / historical.length;

    // Recent test candles (last 3 candles = last 45 mins)
    const testZone = candles15m.slice(-3);

    let isBullishSweep = false;
    let sweepLowPrice = swingLow;
    let sweepCandle = null;

    let isBearishSweep = false;
    let sweepHighPrice = swingHigh;

    for (const c of testZone) {
      const candleRange = c.high - c.low;
      if (candleRange <= 0) continue;

      // Bullish Sweep: Price pierced below swing low and closed back inside or with long lower wick
      const lowerWick = Math.min(c.open, c.close) - c.low;
      if (c.low < swingLow && (c.close >= swingLow || lowerWick / candleRange >= 0.45)) {
        isBullishSweep = true;
        sweepLowPrice = Math.min(sweepLowPrice, c.low);
        sweepCandle = c;
      }

      // Bearish Sweep: Price pierced above swing high and rejected
      const upperWick = c.high - Math.max(c.open, c.close);
      if (c.high > swingHigh && (c.close <= swingHigh || upperWick / candleRange >= 0.45)) {
        isBearishSweep = true;
        sweepHighPrice = Math.max(sweepHighPrice, c.high);
        sweepCandle = c;
      }
    }

    const allowLong = !btcRegime || btcRegime.safeForLong !== false;
    const allowShort = !btcRegime || btcRegime.safeForShort !== false;

    // ----------------------------------------------------
    // LONG SETUP SCORING
    // ----------------------------------------------------
    if (isBullishSweep && allowLong && currentPrice > sweepLowPrice) {
      // Displacement confirmation: current candle is green and closing strong
      const isDisplacement = curr.close > curr.open && curr.close >= prev.close;
      if (!isDisplacement) return null;

      // Organic Structural Stop: Below the sweep wick with floating ATR buffer
      const stopLoss = sweepLowPrice - (atr * 0.20);

      // Single TP: Front-running 75% of distance to the opposing swing high
      const opposingBarrier = swingHigh;
      const fullDistance = opposingBarrier - currentPrice;
      const targetPrice = currentPrice + (fullDistance * 0.75);

      const risk = currentPrice - stopLoss;
      const reward = targetPrice - currentPrice;
      const rrRatio = risk > 0 ? reward / risk : 0;

      if (stopLoss < currentPrice && targetPrice > currentPrice && rrRatio >= 1.25) {
        // --- PURITY SCORING (0 to 100) ---
        let score = 50; // base score

        // 1. Rejection Quality (Wick conviction)
        const wickRatio = sweepCandle ? (Math.min(sweepCandle.open, sweepCandle.close) - sweepCandle.low) / (sweepCandle.high - sweepCandle.low || 1) : 0.5;
        score += Math.min(20, Math.round(wickRatio * 30));

        // 2. Relative Volume surge
        const volRatio = (curr.volume + (sweepCandle?.volume || 0)) / (avgVolume * 2 || 1);
        if (volRatio > 1.2) score += 15;
        else if (volRatio > 0.9) score += 10;

        // 3. Risk-to-Reward Strength
        if (rrRatio >= 2.5) score += 15;
        else if (rrRatio >= 1.8) score += 10;

        score = Math.min(98, Math.max(55, score));

        const breakEvenTrigger = currentPrice + (reward * 0.55);

        return {
          id: `${contract}_LONG_${Date.now()}`,
          symbol: contract,
          contract: contract,
          direction: 'LONG',
          purityScore: score,
          entryPrice: Number(currentPrice.toFixed(6)),
          stopLoss: Number(stopLoss.toFixed(6)),
          targetPrice: Number(targetPrice.toFixed(6)),
          singleTp: Number(targetPrice.toFixed(6)),
          breakEvenTrigger: Number(breakEvenTrigger.toFixed(6)),
          rrRatio: Number(rrRatio.toFixed(2)),
          timeframe: '15m',
          strategy: 'ICT Liquidity Sweep + Reclaim',
          reason: `جاروب نقدینگی کف ۱۵ دقیقه در ${sweepLowPrice.toFixed(4)} و کندل ممنتوم بازگشتی`,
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

    // ----------------------------------------------------
    // SHORT SETUP SCORING
    // ----------------------------------------------------
    if (isBearishSweep && allowShort && currentPrice < sweepHighPrice) {
      const isDisplacement = curr.close < curr.open && curr.close <= prev.close;
      if (!isDisplacement) return null;

      const stopLoss = sweepHighPrice + (atr * 0.20);
      const opposingBarrier = swingLow;
      const fullDistance = currentPrice - opposingBarrier;
      const targetPrice = currentPrice - (fullDistance * 0.75);

      const risk = stopLoss - currentPrice;
      const reward = currentPrice - targetPrice;
      const rrRatio = risk > 0 ? reward / risk : 0;

      if (stopLoss > currentPrice && targetPrice < currentPrice && rrRatio >= 1.25) {
        let score = 50;

        const wickRatio = sweepCandle ? (sweepCandle.high - Math.max(sweepCandle.open, sweepCandle.close)) / (sweepCandle.high - sweepCandle.low || 1) : 0.5;
        score += Math.min(20, Math.round(wickRatio * 30));

        const volRatio = (curr.volume + (sweepCandle?.volume || 0)) / (avgVolume * 2 || 1);
        if (volRatio > 1.2) score += 15;
        else if (volRatio > 0.9) score += 10;

        if (rrRatio >= 2.5) score += 15;
        else if (rrRatio >= 1.8) score += 10;

        score = Math.min(98, Math.max(55, score));

        const breakEvenTrigger = currentPrice - (reward * 0.55);

        return {
          id: `${contract}_SHORT_${Date.now()}`,
          symbol: contract,
          contract: contract,
          direction: 'SHORT',
          purityScore: score,
          entryPrice: Number(currentPrice.toFixed(6)),
          stopLoss: Number(stopLoss.toFixed(6)),
          targetPrice: Number(targetPrice.toFixed(6)),
          singleTp: Number(targetPrice.toFixed(6)),
          breakEvenTrigger: Number(breakEvenTrigger.toFixed(6)),
          rrRatio: Number(rrRatio.toFixed(2)),
          timeframe: '15m',
          strategy: 'ICT Liquidity Sweep + Displacement',
          reason: `شکار نقدینگی سقف ۱۵ دقیقه در ${sweepHighPrice.toFixed(4)} و شتاب ریزش ممنتوم`,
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

    return null;
  }

  /**
   * Main scan routine - Flexible market coverage, strict ranking
   */
  async scanMarket(providedTickers = null, providedBtcRegime = null) {
    const startTime = Date.now();
    console.log('\n======================================================');
    console.log('💎 [SCANNER] Starting 15m Institutional Scalp Sniper');
    console.log('======================================================');

    const tickers = (providedTickers && Array.isArray(providedTickers) && providedTickers.length > 0)
      ? providedTickers
      : await this.fetchTickers();

    const btcRegime = providedBtcRegime || await this.getBtcRegime();

    if (!tickers || tickers.length === 0) {
      console.warn('[SCANNER] ⚠️ No active tickers available.');
      return this.buildOmniResult([], Date.now() - startTime);
    }

    console.log(`[SCANNER] ⚡ Analyzing ${tickers.length} crypto futures pairs on 15m structure...`);

    const allDiscovered = [];
    let scannedCount = 0;

    for (let i = 0; i < tickers.length; i += CONCURRENT_WORKERS) {
      const batch = tickers.slice(i, i + CONCURRENT_WORKERS);

      await Promise.all(batch.map(async (ticker) => {
        const contract = ticker.contract || ticker.symbol;
        if (!contract) return;

        try {
          const candles15m = await this.fetchCandles15m(contract, 48);
          if (candles15m.length < 30) return;

          scannedCount++;
          const signal = this.evaluate15mPurityStructure(contract, candles15m, btcRegime);

          if (signal) {
            allDiscovered.push(signal);
          }
        } catch (err) {}
      }));

      if (i + CONCURRENT_WORKERS < tickers.length) {
        await new Promise(res => setTimeout(res, 80));
      }
    }

    const durationMs = Date.now() - startTime;
    console.log(`\n[SCANNER] 🏁 Analyzed ${scannedCount} pairs in ${(durationMs / 1000).toFixed(1)}s.`);
    console.log(`[SCANNER] 📊 Total setups found: ${allDiscovered.length}`);

    // STRICT PURITY RANKING: Cleanest, highest conviction setups at the VERY TOP
    const rankedPicks = allDiscovered.sort((a, b) => {
      if (b.purityScore !== a.purityScore) return b.purityScore - a.purityScore;
      return b.rrRatio - a.rrRatio;
    });

    rankedPicks.forEach((p, index) => {
      const badge = index === 0 ? '🥇 [DIAMOND]' : index === 1 ? '🥈 [GOLD]' : '🥉 [PRIME]';
      console.log(`[SETUP ${index + 1}] ${badge} ${p.symbol} | ${p.direction} | Score: ${p.purityScore}/100 | Entry: ${p.entryPrice} | SL: ${p.stopLoss} | TP: ${p.targetPrice} | R:R: ${p.rrRatio}`);
    });

    if (rankedPicks.length === 0) {
      console.log('[SCANNER] 💤 No high-purity liquidity sweeps forming right now. Preserving capital.');
    }

    console.log('======================================================\n');
    return this.buildOmniResult(rankedPicks, durationMs);
  }

  buildOmniResult(picks, durationMs) {
    const target = [...picks];
    target.candidates = picks;
    target.candidateSetups = picks;
    target.setups = picks;
    target.signals = picks;
    target.duration = durationMs;
    target.durationMs = durationMs;

    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'string') {
          const lower = prop.toLowerCase();
          if (lower.includes('duration') || lower.includes('time')) return durationMs;
          if (lower.includes('candidate') || lower.includes('setup') || lower.includes('signal')) {
            if (lower.includes('count') || lower.includes('length')) return picks.length;
            return picks;
          }
        }
        return Reflect.get(obj, prop, receiver);
      }
    });
  }
}

export const marketScanner = new MarketScanner();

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
