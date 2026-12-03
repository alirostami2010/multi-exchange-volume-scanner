import { fetchCandles, fetchTickers, fetchContracts } from '../services/gate.js';

const MIN_24H_QUOTE_VOLUME = 2_000_000;
const MAX_SYMBOLS = 45;

function average(values) {
  if (!values || values.length === 0) return 0;
  return values.reduce((sum, val) => sum + val, 0) / values.length;
}

function calculateRsi(candles, period = 14) {
  if (!candles || candles.length <= period) return 50;
  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) {
      avgGain = (avgGain * (period - 1) + diff) / period;
      avgLoss = (avgLoss * (period - 1)) / period;
    } else {
      avgGain = (avgGain * (period - 1)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.abs(diff)) / period;
    }
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function computeAtr(candles, period = 14) {
  if (!candles || candles.length < period + 1) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trs.push(tr);
  }
  return average(trs.slice(-period));
}

export async function getBtcRegime() {
  try {
    const [c1h, c15m] = await Promise.all([
      fetchCandles('BTC_USDT', '1h', 72),
      fetchCandles('BTC_USDT', '15m', 48)
    ]);

    if (!c1h.length || !c15m.length) {
      return { trend: 'NEUTRAL', safeForLong: true, safeForShort: true, btc1hRsi: 50, btc15mRsi: 50, change6h: 0 };
    }

    const currentPrice = c15m[c15m.length - 1].close;
    const price6hAgo = c1h[Math.max(0, c1h.length - 7)].close;
    const change6h = ((currentPrice - price6hAgo) / price6hAgo) * 100;

    const btc1hRsi = calculateRsi(c1h, 14);
    const btc15mRsi = calculateRsi(c15m, 14);

    let trend = 'RANGE';
    if (change6h > 1.2 && btc15mRsi > 52) trend = 'BULLISH';
    else if (change6h < -1.2 && btc15mRsi < 48) trend = 'BEARISH';

    const isSevereDumping = btc15mRsi < 32 || (change6h < -2.5 && c15m[c15m.length - 1].close < c15m[c15m.length - 2].close);
    const isSeverePumping = btc15mRsi > 72 || change6h > 3.0;

    return {
      trend,
      btc1hRsi: Number(btc1hRsi.toFixed(1)),
      btc15mRsi: Number(btc15mRsi.toFixed(1)),
      change6h: Number(change6h.toFixed(2)),
      safeForLong: !isSevereDumping,
      safeForShort: !isSeverePumping
    };
  } catch (err) {
    return { trend: 'NEUTRAL', safeForLong: true, safeForShort: true, btc1hRsi: 50, btc15mRsi: 50, change6h: 0 };
  }
}

function detectStructuralIgnition(c1h, c15m, c5m, btcRegime) {
  if (c1h.length < 30 || c15m.length < 20 || c5m.length < 15) return null;

  const currentPrice = c5m[c5m.length - 1].close;
  const currentVolume = c5m[c5m.length - 1].volume;
  const avgVolume5m = average(c5m.slice(-15, -1).map(c => c.volume));
  const volumeMultiplier = avgVolume5m > 0 ? currentVolume / avgVolume5m : 1;

  const lookback1h = c1h.slice(-72);
  let swingLow = Infinity;
  let swingHigh = -Infinity;

  for (let i = 5; i < lookback1h.length - 2; i++) {
    const low = lookback1h[i].low;
    const high = lookback1h[i].high;

    if (low < swingLow) swingLow = low;
    if (high > swingHigh) swingHigh = high;
  }

  const rsi1h = calculateRsi(c1h, 14);
  const rsi5m = calculateRsi(c5m, 14);
  const atr5m = computeAtr(c5m, 14);

  const coin6hAgo = c1h[Math.max(0, c1h.length - 7)].close;
  const coinReturn6h = ((currentPrice - coin6hAgo) / coin6hAgo) * 100;
  const relativeStrengthVsBtc = coinReturn6h - btcRegime.change6h;

  const recent5mLow = Math.min(...c5m.slice(-8).map(c => c.low));
  const distanceToSwingLow = ((recent5mLow - swingLow) / swingLow) * 100;

  const isFloorManipulatedAndCleared = distanceToSwingLow <= 0.45 && distanceToSwingLow >= -1.2;

  const prev3CandlesHigh = Math.max(...c5m.slice(-4, -1).map(c => c.high));
  const hasDisplacementLong = currentPrice > prev3CandlesHigh && c5m[c5m.length - 1].close > c5m[c5m.length - 1].open;
  const isVolumeExploding = volumeMultiplier >= 1.6;

  const btcShieldLong = btcRegime.safeForLong || relativeStrengthVsBtc >= 2.0;

  if (isFloorManipulatedAndCleared && hasDisplacementLong && isVolumeExploding && btcShieldLong) {
    const stopLoss = Math.min(recent5mLow, swingLow) - (atr5m * 0.4);
    const slDistPercent = ((currentPrice - stopLoss) / currentPrice) * 100;

    if (slDistPercent >= 0.7 && slDistPercent <= 3.8) {
      const risk = currentPrice - stopLoss;
      const tp1 = currentPrice + (risk * 1.5);
      const tp2 = currentPrice + (risk * 3.0);
      const tp3 = currentPrice + (risk * 5.0);

      return {
        direction: 'LONG',
        pattern: 'MANIPULATION_CLEARED_REVERSAL',
        structuralZone: 'FLOOR_ACCUMULATION',
        entryPrice: currentPrice,
        stopLoss: Number(stopLoss.toFixed(6)),
        tp1: Number(tp1.toFixed(6)),
        tp2: Number(tp2.toFixed(6)),
        tp3: Number(tp3.toFixed(6)),
        slPercent: Number(slDistPercent.toFixed(2)),
        relativeBtc: Number(relativeStrengthVsBtc.toFixed(2)),
        volumeMultiplier: Number(volumeMultiplier.toFixed(2)),
        rsi1h: Number(rsi1h.toFixed(1)),
        rsi5m: Number(rsi5m.toFixed(1)),
        btcAtSignal: {
          trend: btcRegime.trend,
          change6h: btcRegime.change6h,
          btc15mRsi: btcRegime.btc15mRsi
        },
        explanation: 'دستکاری کف پاکسازی شد، شکست ساختار ۵ دقیقه با جهش حجم رخ داد و مقاومت نسبی در برابر بیت‌کوین تایید است.'
      };
    }
  }

  const recent5mHigh = Math.max(...c5m.slice(-8).map(c => c.high));
  const distanceToSwingHigh = ((recent5mHigh - swingHigh) / swingHigh) * 100;

  const isCeilingManipulatedAndCleared = distanceToSwingHigh >= -0.45 && distanceToSwingHigh <= 1.2;

  const prev3CandlesLow = Math.min(...c5m.slice(-4, -1).map(c => c.low));
  const hasDisplacementShort = currentPrice < prev3CandlesLow && c5m[c5m.length - 1].close < c5m[c5m.length - 1].open;

  const btcShieldShort = btcRegime.safeForShort || relativeStrengthVsBtc <= -2.0;

  if (isCeilingManipulatedAndCleared && hasDisplacementShort && isVolumeExploding && btcShieldShort) {
    const stopLoss = Math.max(recent5mHigh, swingHigh) + (atr5m * 0.4);
    const slDistPercent = ((stopLoss - currentPrice) / currentPrice) * 100;

    if (slDistPercent >= 0.7 && slDistPercent <= 3.8) {
      const risk = stopLoss - currentPrice;
      const tp1 = currentPrice - (risk * 1.5);
      const tp2 = currentPrice - (risk * 3.0);
      const tp3 = currentPrice - (risk * 5.0);

      return {
        direction: 'SHORT',
        pattern: 'MANIPULATION_CLEARED_REVERSAL',
        structuralZone: 'CEILING_DISTRIBUTION',
        entryPrice: currentPrice,
        stopLoss: Number(stopLoss.toFixed(6)),
        tp1: Number(tp1.toFixed(6)),
        tp2: Number(tp2.toFixed(6)),
        tp3: Number(tp3.toFixed(6)),
        slPercent: Number(slDistPercent.toFixed(2)),
        relativeBtc: Number(relativeStrengthVsBtc.toFixed(2)),
        volumeMultiplier: Number(volumeMultiplier.toFixed(2)),
        rsi1h: Number(rsi1h.toFixed(1)),
        rsi5m: Number(rsi5m.toFixed(1)),
        btcAtSignal: {
          trend: btcRegime.trend,
          change6h: btcRegime.change6h,
          btc15mRsi: btcRegime.btc15mRsi
        },
        explanation: 'استاپ‌های سقف جمع‌آوری شدند، چرخش نزولی ۵ دقیقه با جهش حجم تایید شد و پتانسیل ریزش آزاد است.'
      };
    }
  }

  return null;
}

function evaluateSafetyChecklist(setup, btcRegime) {
  let score = 0;
  const checks = {
    trapCleared: false,
    volumeIgnition: false,
    tightStructuralSl: false,
    btcShieldConfirmed: false,
    rsiMomentumClean: false
  };

  if (setup.pattern === 'MANIPULATION_CLEARED_REVERSAL') {
    checks.trapCleared = true;
    score++;
  }

  if (setup.volumeMultiplier >= 1.7) {
    checks.volumeIgnition = true;
    score++;
  }

  if (setup.slPercent >= 0.8 && setup.slPercent <= 3.2) {
    checks.tightStructuralSl = true;
    score++;
  }

  if (setup.direction === 'LONG') {
    if (btcRegime.safeForLong && setup.relativeBtc >= 0.5) {
      checks.btcShieldConfirmed = true;
      score++;
    }
    if (setup.rsi5m >= 48 && setup.rsi5m <= 68) {
      checks.rsiMomentumClean = true;
      score++;
    }
  } else {
    if (btcRegime.safeForShort && setup.relativeBtc <= -0.5) {
      checks.btcShieldConfirmed = true;
      score++;
    }
    if (setup.rsi5m <= 52 && setup.rsi5m >= 32) {
      checks.rsiMomentumClean = true;
      score++;
    }
  }

  return {
    score,
    isVip: score >= 4,
    isCrownVip: score === 5,
    checks
  };
}

export async function scanMarket(preloadedRegime = null) {
  const startTime = Date.now();
  const btcRegime = preloadedRegime || await getBtcRegime();
  const [tickers, contracts] = await Promise.all([
    fetchTickers(),
    fetchContracts()
  ]);

  const activeContractMap = new Set(
    contracts.filter(c => !c.in_delisting).map(c => c.name)
  );

  const eligible = tickers
    .filter(t => t.contract.endsWith('_USDT') && t.contract !== 'BTC_USDT')
    .filter(t => activeContractMap.has(t.contract))
    .filter(t => parseFloat(t.volume_24h_quote || '0') >= MIN_24H_QUOTE_VOLUME)
    .sort((a, b) => parseFloat(b.volume_24h_quote) - parseFloat(a.volume_24h_quote))
    .slice(0, MAX_SYMBOLS);

  const signals = [];

  for (const item of eligible) {
    try {
      const symbol = item.contract;
      const [c1h, c15m, c5m] = await Promise.all([
        fetchCandles(symbol, '1h', 72),
        fetchCandles(symbol, '15m', 48),
        fetchCandles(symbol, '5m', 30)
      ]);

      const setup = detectStructuralIgnition(c1h, c15m, c5m, btcRegime);
      if (setup) {
        const vipStatus = evaluateSafetyChecklist(setup, btcRegime);
        signals.push({
          symbol,
          timestamp: Date.now(),
          ...setup,
          vipScore: vipStatus.score,
          isVip: vipStatus.isVip,
          isCrownVip: vipStatus.isCrownVip,
          checklist: vipStatus.checks
        });
      }
    } catch (e) {
      // ادامه اسکن بدون توقف سیستم
    }
  }

  signals.sort((a, b) => b.vipScore - a.vipScore || b.volumeMultiplier - a.volumeMultiplier);

  return {
    scanTime: Date.now(),
    durationMs: Date.now() - startTime,
    scannedCount: eligible.length,
    btcRegime,
    signalsCount: signals.length,
    signals
  };
}
