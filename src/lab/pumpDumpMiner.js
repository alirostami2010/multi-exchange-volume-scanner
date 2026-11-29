import fs from 'node:fs/promises';
import path from 'node:path';
import {
  requestGate,
  closedCandles,
  mapPool,
  number,
  positive,
  round,
  requireArray,
} from '../services/gate.js';
import { indicators } from '../scanner/marketScanner.js';

const LAB_FILE = path.resolve(process.cwd(), 'data', 'pump-dna-lab.json');
const HOUR = 3600;

const NON_CRYPTO = new Set([
  'XAU','XAUT','PAXG','XAG','XPT','CL','BZ','NG','SPY','QQQ','TQQQX','SQQQ','SOXL','SOXS','UVXY',
  'NAS100','SPCX','EWY','KORU','NVDA','AMD','TSLA','AAPL','MSFT','AMZN','GOOGL','META','NFLX',
  'ORCL','IBM','INTC','INTW','TSM','AVGO','MU','MUU','MRVL','MVLL','ARM','SMCI','DELL','HPQ',
  'PLTR','COIN','MSTR','HOOD','CRCL','CRWV','NBIS','IREN','RKLB','SNDK','WDC','SKHY','SKHYNIX',
  'SAMSUNG','HYUNDAI','CXMT','DRAM','LITE','COHR','AAOI','AXTI','BE','SNXX','CBRS','KSTR','SKDD',
  'BMNR','ZHONGJI','ZHIPU','MINIMAX','UNITREE'
]);

const isCrypto = name => !NON_CRYPTO.has(String(name).replace(/_USDT$/, '').toUpperCase());
const mean = arr => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);
const stdDev = arr => {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  return Math.sqrt(mean(arr.map(x => (x - m) ** 2)));
};
const pct = (c, t) => (t > 0 ? Math.round((c / t) * 100) : 0);

// محاسبه تمام اندیکاتورها، اسیلاتورها، جریان پول و جزئیات میکرو روی کندل‌های ۱ ساعته
function enrichFullIndicators1H(candles) {
  const base = indicators(candles);
  let obv = 0;
  let adLine = 0;

  return base.map((c, idx) => {
    const prev = base[idx - 1];
    const vol = c.quoteTurnover ?? c.volumeContracts ?? 0;
    const rng = c.high - c.low;

    // OBV & Accumulation/Distribution (CVD Proxy)
    if (prev) {
      if (c.close > prev.close) obv += vol;
      else if (c.close < prev.close) obv -= vol;
    }
    const clv = rng > 0 ? ((c.close - c.low) - (c.high - c.close)) / rng : 0;
    adLine += clv * vol;

    const w14 = base.slice(Math.max(0, idx - 13), idx + 1);
    const w20 = base.slice(Math.max(0, idx - 19), idx + 1);
    const w24 = base.slice(Math.max(0, idx - 23), idx + 1);

    // Bollinger Bands (20, 2) + Keltner Channel (20, 1.5) -> TTM Squeeze
    const closes20 = w20.map(x => x.close);
    const sma20 = mean(closes20);
    const sd20 = stdDev(closes20);
    const bbUpper = sma20 + 2 * sd20;
    const bbLower = sma20 - 2 * sd20;
    const bbWidthPct = sma20 > 0 ? ((bbUpper - bbLower) / sma20) * 100 : 0;
    const bbPctB = bbUpper > bbLower ? (c.close - bbLower) / (bbUpper - bbLower) : 0.5;
    const kcUpper = c.ema20 + 1.5 * (c.atr || 0);
    const kcLower = c.ema20 - 1.5 * (c.atr || 0);
    const ttmSqueezeOn = bbUpper <= kcUpper && bbLower >= kcLower;

    // Stochastic (14) & Williams %R (14)
    const hh14 = Math.max(...w14.map(x => x.high));
    const ll14 = Math.min(...w14.map(x => x.low));
    const stochK = hh14 > ll14 ? ((c.close - ll14) / (hh14 - ll14)) * 100 : 50;
    const williamsR = hh14 > ll14 ? ((hh14 - c.close) / (hh14 - ll14)) * -100 : -50;

    // CCI (20)
    const tps = w20.map(x => (x.high + x.low + x.close) / 3);
    const tpMean = mean(tps);
    const meanDev = mean(tps.map(x => Math.abs(x - tpMean))) || 1;
    const cci = ((tps.at(-1) - tpMean) / (0.015 * meanDev));

    // MFI (Money Flow Index 14)
    let posMf = 0, negMf = 0;
    for (let k = Math.max(1, idx - 13); k <= idx; k++) {
      const tpNow = (base[k].high + base[k].low + base[k].close) / 3;
      const tpPrev = (base[k - 1].high + base[k - 1].low + base[k - 1].close) / 3;
      const rawMf = tpNow * (base[k].quoteTurnover ?? base[k].volumeContracts ?? 1);
      if (tpNow > tpPrev) posMf += rawMf;
      else if (tpNow < tpPrev) negMf += rawMf;
    }
    const mfi = negMf === 0 ? 100 : 100 - 100 / (1 + posMf / negMf);

    // 24h Rolling VWAP & ROC (6h)
    const vwapNum = w24.reduce((s, x) => s + ((x.high + x.low + x.close) / 3) * (x.quoteTurnover ?? x.volumeContracts ?? 1), 0);
    const vwapDen = w24.reduce((s, x) => s + (x.quoteTurnover ?? x.volumeContracts ?? 1), 0) || 1;
    const vwap24 = vwapNum / vwapDen;
    const c6Ago = base[Math.max(0, idx - 6)]?.close || c.close;
    const roc6h = ((c.close - c6Ago) / c6Ago) * 100;

    // Micro-Candle Details
    const body = Math.abs(c.close - c.open);
    const bodyRatio = rng > 0 ? body / rng : 0;
    const upperWickRatio = rng > 0 ? (c.high - Math.max(c.open, c.close)) / rng : 0;
    const lowerWickRatio = rng > 0 ? (Math.min(c.open, c.close) - c.low) / rng : 0;
    const isDoji = bodyRatio <= 0.18;
    const isInsideBar = prev ? c.high <= prev.high && c.low >= prev.low : false;

    const hourUtc = new Date(c.time * 1000).getUTCHours();
    const session = hourUtc < 8 ? 'ASIA' : hourUtc < 13 ? 'EUROPE' : hourUtc < 21 ? 'US_NY' : 'LATE_UTC';

    return {
      ...c,
      sma20, bbWidthPct, bbPctB, ttmSqueezeOn,
      stochK, williamsR, cci, mfi, vwap24, roc6h,
      obv, adLine,
      bodyRatio, upperWickRatio, lowerWickRatio, isDoji, isInsideBar,
      hourUtc, session,
    };
  });
}

function getBtcContext(btcMap, c1h, idx, len) {
  const b0 = btcMap.get(c1h[idx]?.time);
  const bPre = btcMap.get(c1h[Math.max(0, idx - 6)]?.time);
  const bEnd = btcMap.get(c1h[Math.min(c1h.length - 1, idx + len - 1)]?.time);
  if (!b0) return { regimeAtStart: 'NEUTRAL', btcMoveDuringPct: 0, btcPre6hPct: 0, btcRsiAtStart: 50, btcStoppedIt: false };

  const regimeAtStart = b0.close > b0.ema50 ? 'BULLISH' : b0.close < b0.ema50 ? 'BEARISH' : 'NEUTRAL';
  const btcPre6hPct = bPre ? round(((b0.close - bPre.close) / bPre.close) * 100, 2) : 0;
  const btcMoveDuringPct = bEnd ? round(((bEnd.close - b0.open) / b0.open) * 100, 2) : 0;
  const bAfter = btcMap.get(c1h[Math.min(c1h.length - 1, idx + len)]?.time);
  const btcEndShock = bAfter && bEnd ? ((bAfter.close - bEnd.close) / bEnd.close) * 100 : 0;

  return {
    regimeAtStart,
    btcRsiAtStart: round(b0.rsi || 50, 1),
    btcPre6hPct,
    btcMoveDuringPct,
    btcCalmBefore: Math.abs(btcPre6hPct) <= 1.25,
    btcMovedSameDir: (btcMoveDuringPct > 0.3 && c1h[idx].close > c1h[idx].open) || (btcMoveDuringPct < -0.3 && c1h[idx].close < c1h[idx].open),
    btcStoppedIt: Math.abs(btcEndShock) >= 0.85,
  };
}

function extractMovesForSymbol(marketInfo, c1h, btcMap, side) {
  const { symbol, fundingRate } = marketInfo;
  const long = side === 'LONG';
  const moves = [];
  let i = 26;

  while (i < c1h.length - 8) {
    const sC = c1h[i];
    const atr = sC.atr || sC.close * 0.015;
    const isDir = c => (long ? c.close > c.open : c.close < c.open);
    const move1h = long ? ((sC.high - sC.open) / sC.open) * 100 : ((sC.open - sC.low) / sC.open) * 100;

    if (!isDir(sC) || move1h < 1.8) { i++; continue; }

    let endIdx = i;
    let peakPrice = long ? sC.high : sC.low;
    let pauseUsed = false;

    for (let j = i + 1; j < Math.min(c1h.length - 6, i + 12); j++) {
      const cj = c1h[j];
      const ext = long ? cj.high > peakPrice : cj.low < peakPrice;
      if (ext) {
        peakPrice = long ? cj.high : cj.low;
        endIdx = j;
        pauseUsed = false;
      } else if (!pauseUsed && (long ? cj.close >= sC.open : cj.close <= sC.open)) {
        pauseUsed = true;
      } else {
        break;
      }
    }

    const totalMovePct = long ? ((peakPrice - sC.open) / sC.open) * 100 : ((sC.open - peakPrice) / sC.open) * 100;
    const moveInAtr = Math.abs(peakPrice - sC.open) / atr;

    if (totalMovePct < 6.5 && moveInAtr < 3.8) { i++; continue; }

    const durationHours = endIdx - i + 1;
    const preGradual = c1h.slice(i - 15, i - 3);
    const preImmediate = c1h.slice(i - 3, i);
    const preLast = preImmediate.at(-1);
    const waveCandles = c1h.slice(i, endIdx + 1);
    const postCandles = c1h.slice(endIdx + 1, endIdx + 7);
    const peakCandle = c1h[endIdx];

    // ۱. رفتار تدریجی (۱۲ تا ۳ ساعت قبل)
    const avgBbWidthPre = round(mean(preGradual.map(c => c.bbWidthPct)), 2);
    const hadTtmSqueezePre = preGradual.some(c => c.ttmSqueezeOn) || preImmediate.some(c => c.ttmSqueezeOn);
    const hadTightCompression = avgBbWidthPre <= 4.8 || hadTtmSqueezePre;
    const obvRisingPre = preLast.obv > preGradual[0].obv;
    const adRisingPre = preLast.adLine > preGradual[0].adLine;
    const stealthFlowAligned = long ? (obvRisingPre || adRisingPre) : (!obvRisingPre || !adRisingPre);
    const higherLowsPre = long
      ? preImmediate[2].low >= preImmediate[1].low && preImmediate[1].low >= preImmediate[0].low
      : preImmediate[2].high <= preImmediate[1].high && preImmediate[1].high <= preImmediate[0].high;

    // ۲. رفتار لحظه قبل از شروع (۳ ساعت آخر + اسیلاتورها و میکروکندل‌ها)
    const boxLow = Math.min(...preGradual.map(c => c.low));
    const boxHigh = Math.max(...preGradual.map(c => c.high));
    const hadStopHuntPre = long
      ? preImmediate.some(c => c.low < boxLow && c.close >= boxLow * 0.998)
      : preImmediate.some(c => c.high > boxHigh && c.close <= boxHigh * 1.002);
    const volumeDryUpPre = preImmediate.some(c => (c.volumeRatio || 1) <= 0.72);
    const hadDojiOrInsideBarPre = preImmediate.some(c => c.isDoji || c.isInsideBar);
    const emaRibbonTightPre = Math.abs(preLast.ema9 - preLast.ema20) / preLast.close <= 0.008;
    const emaAlignedPre = long ? preLast.ema20 >= preLast.ema50 * 0.995 : preLast.ema20 <= preLast.ema50 * 1.005;
    const aboveEma200Pre = long ? sC.close > sC.ema200 : sC.close < sC.ema200;
    const aboveVwap24AtStart = long ? sC.close >= sC.vwap24 : sC.close <= sC.vwap24;

    const rsiPre = round(preLast.rsi || 50, 1);
    const mfiPre = round(preLast.mfi || 50, 1);
    const stochPre = round(preLast.stochK || 50, 1);
    const cciAtStart = round(sC.cci || 0, 0);
    const macdCrossAtStart = long ? sC.macdHist > 0 && preLast.macdHist <= 0 : sC.macdHist < 0 && preLast.macdHist >= 0;
    const adxRisingAtStart = (sC.adx || 0) > (preLast.adx || 0) && (long ? sC.plusDI > sC.minusDI : sC.minusDI > sC.plusDI);
    const cciBreakout100 = long ? cciAtStart >= 100 : cciAtStart <= -100;

    // ۳. شروع حرکت و انرژی در مسیر
    const initialEnergyVol = round(sC.volumeRatio || 1, 2);
    const startBodyRatio = round(sC.bodyRatio, 2);
    const broke20hStructureAtStart = long ? sC.close > boxHigh : sC.close < boxLow;
    const bbBreakoutAtStart = long ? sC.bbPctB >= 0.95 : sC.bbPctB <= 0.05;
    const midCandles = waveCandles.slice(1);
    const midEnergyAddedVol = midCandles.length ? round(Math.max(...midCandles.map(c => c.volumeRatio || 1)), 2) : 0;
    const hadMidWayFuelInjection = durationHours >= 2 && midEnergyAddedVol >= 1.8;

    // ۴. پایان حرکت، اسیلاتورهای قله و ماندگاری
    const hadClimaxExhaustionWick = (long ? peakCandle.upperWickRatio : peakCandle.lowerWickRatio) >= 0.40;
    const peakRsi = round(peakCandle.rsi || 50, 1);
    const peakMfi = round(peakCandle.mfi || 50, 1);
    const peakStoch = round(peakCandle.stochK || 50, 1);
    const hadOscillatorExtremeAtEnd = long ? (peakRsi >= 74 || peakMfi >= 80) : (peakRsi <= 26 || peakMfi <= 20);
    const hadVolumeDivergenceAtEnd = durationHours >= 3 && (peakCandle.volumeRatio || 1) < initialEnergyVol * 0.75;

    const priceAfter6h = postCandles.at(-1)?.close ?? peakCandle.close;
    const retainedMove = long ? priceAfter6h - sC.open : sC.open - priceAfter6h;
    const retentionPct = Math.max(0, Math.min(100, Math.round((retainedMove / Math.abs(peakPrice - sC.open)) * 100)));
    const isSustainableMove = retentionPct >= 55;

    const btcCtx = getBtcContext(btcMap, c1h, i, durationHours);
    const coinAlphaVsBtc = round(long ? totalMovePct - btcCtx.btcMoveDuringPct : totalMovePct + btcCtx.btcMoveDuringPct, 2);
    const fundingSqueezeAligned = fundingRate != null && (long ? fundingRate < 0 : fundingRate > 0.0001);

    const startReasons = [
      hadTtmSqueezePre ? 'قفل فنر TTM Squeeze (بولینگر داخل کلتنر)' : null,
      hadDojiOrInsideBarPre ? 'الگوی میکرو Inside-Bar / Doji قبل از انفجار' : null,
      volumeDryUpPre ? 'خشک شدن کامل حجم مخالف قبل از استارت' : null,
      stealthFlowAligned ? 'واگرایی مثبت OBV و ورود پول پنهان در ۱۲ ساعت قبل' : null,
      hadStopHuntPre ? 'شکار استاپ‌هانت (Shakeout) قبل از حرکت' : null,
      cciBreakout100 ? 'شکست سطح ±100 در اسیلاتور CCI و انفجار مومنتوم' : null,
    ].filter(Boolean);

    const endReasons = [
      hadClimaxExhaustionWick ? 'شدوی بلند تخلیه نهنگ‌ها در کندل قله/کف' : null,
      hadOscillatorExtremeAtEnd ? 'اشباع همزمان RSI (' + peakRsi + ') و MFI (' + peakMfi + ')' : null,
      hadVolumeDivergenceAtEnd ? 'واگرایی و افت حجم در کندل‌های پایانی' : null,
      btcCtx.btcStoppedIt ? 'ضربه ناگهانی خلاف جهت از سمت بیت‌کوین' : null,
    ].filter(Boolean);

    moves.push({
      symbol, side,
      startTime: new Date(sC.time * 1000).toISOString(),
      session: sC.session,
      hourUtc: sC.hourUtc,
      durationHours,
      totalMovePct: round(totalMovePct, 2),
      moveInAtr: round(moveInAtr, 1),
      oscillatorsAtStart: { rsiPre, mfiPre, stochPre, cciAtStart, macdCrossAtStart, adx: round(sC.adx || 0, 1) },
      oscillatorsAtEnd: { peakRsi, peakMfi, peakStoch },
      ignitionAndDuring: { initialEnergyVol, startBodyRatio, midEnergyAddedVol, hadMidWayFuelInjection, broke20hStructureAtStart },
      endAndSustainability: { retentionPct, isSustainableMove, hadClimaxExhaustionWick, hadOscillatorExtremeAtEnd },
      btcContext: { ...btcCtx, coinAlphaVsBtc },
      startReasons: startReasons.length ? startReasons : ['شکست مستقیم سقف/کف با ورود حجم مارکت'],
      endReasons: endReasons.length ? endReasons : ['برخورد به مقاومت/حمایت ماژور و سیو سود'],
      traitFlags: {
        aboveVwap24AtStart,
        cciBreakout100,
        broke20hStructureAtStart,
        bbBreakoutAtStart,
        strongInitialEnergy: initialEnergyVol >= 1.8,
        strongStartCandleBody: startBodyRatio >= 0.58,
        adxRisingAtStart,
        emaAlignedPre,
        aboveEma200Pre,
        emaRibbonTightPre,
        rsiSweetSpotPre: long ? rsiPre >= 45 && rsiPre <= 66 : rsiPre >= 34 && rsiPre <= 55,
        mfiHealthyPre: long ? mfiPre >= 45 && mfiPre <= 70 : mfiPre >= 30 && mfiPre <= 55,
        hadTightCompression,
        hadTtmSqueezePre,
        stealthFlowAligned,
        volumeDryUpPre,
        hadDojiOrInsideBarPre,
        higherLowsPre,
        hadStopHuntPre,
        macdCrossAtStart,
        hadMidWayFuelInjection,
        isSustainableMove,
        hadClimaxExhaustionWick,
        hadOscillatorExtremeAtEnd,
        btcAlignedOrCalm: (long ? btcCtx.regimeAtStart !== 'BEARISH' : btcCtx.regimeAtStart !== 'BULLISH') || btcCtx.btcCalmBefore,
        fundingSqueezeAligned,
      },
    });

    i = endIdx + 3;
  }
  return moves;
}

function summarizeTraits(moves, side) {
  const total = moves.length;
  if (!total) return { count: 0, avgMovePct: 0, avgDurationH: 0, avgInitialEnergy: 0, avgRetentionPct: 0, rankedFactors: [], sessionStats: {} };

  const defs = [
    ['aboveVwap24AtStart', 'IND_VWAP', side === 'LONG' ? 'تثبیت قیمت بالای VWAP بیست‌وچهار ساعته در لحظه استارت' : 'تثبیت قیمت زیر VWAP بیست‌وچهار ساعته در لحظه استارت'],
    ['cciBreakout100', 'OSC_CCI', side === 'LONG' ? 'شکست سطح +100 در اسیلاتور CCI در کندل شروع' : 'شکست سطح -100 در اسیلاتور CCI در کندل شروع'],
    ['bbBreakoutAtStart', 'IND_BB', 'عبور قدرتمند قیمت از باند بولینگر (%B بالای 0.95 یا زیر 0.05) در کندل اول'],
    ['broke20hStructureAtStart', 'PRICE_ACTION', 'شکست سقف/کف ۲۰ ساعته در همان کندل اول شروع حرکت'],
    ['strongStartCandleBody', 'MICRO_CANDLE', 'کندل استارت پرقدرت و بدون شدو (بدنه بالای ۵۸٪ کل کندل)'],
    ['strongInitialEnergy', 'VOLUME_ENERGY', 'انرژی اولیه انفجاری (حجم کندل اول بالای ۱.۸ برابر میانگین ۲۰ ساعته)'],
    ['adxRisingAtStart', 'IND_ADX', 'خیزش شاخص قدرت روند (ADX رو به بالا + برتری DI در جهت حرکت)'],
    ['stealthFlowAligned', 'VOLUME_FLOW', 'ورود خزنده پول هوشمند (رشد پیش‌دستانه OBV و خط انباشت A/D در ۱۲ ساعت قبل)'],
    ['emaAlignedPre', 'IND_EMA', 'هم‌راستایی میانگین‌های EMA20 و EMA50 قبل از شروع حرکت'],
    ['aboveEma200Pre', 'IND_EMA200', side === 'LONG' ? 'قرار داشتن قیمت بالای EMA200 یک‌ساعته' : 'قرار داشتن قیمت زیر EMA200 یک‌ساعته'],
    ['rsiSweetSpotPre', 'OSC_RSI', side === 'LONG' ? 'قرار داشتن RSI بین ۴۵ تا ۶۶ قبل از استارت (فضای کافی برای رشد)' : 'قرار داشتن RSI بین ۳۴ تا ۵۵ قبل از استارت ریزش'],
    ['mfiHealthyPre', 'OSC_MFI', 'تأیید شاخص جریان پول (MFI) و عدم اشباع قبل از شروع حرکت'],
    ['hadTightCompression', 'VOLATILITY', 'جمع شدن فنر قیمت (پهنای باند بولینگر کم یا TTM Squeeze در ۱۲ ساعت قبل)'],
    ['emaRibbonTightPre', 'IND_RIBBON', 'فشردگی و به هم پیچیدن میانگین‌های EMA9 و EMA20 قبل از انفجار'],
    ['volumeDryUpPre', 'VOLUME_MICRO', 'خشک شدن حجم (کندل بسیار کم‌حجم) در ۳ ساعتِ منتهی به استارت'],
    ['hadDojiOrInsideBarPre', 'MICRO_CANDLE', 'شکل‌گیری کندل میکرو Inside-Bar یا Doji (مکث بازارگردان) درست قبل از حرکت'],
    ['higherLowsPre', 'MICRO_STRUCTURE', side === 'LONG' ? 'ساختن ۳ کفِ بالاتر پله‌ای (Higher Lows) قبل از پامپ' : 'ساختن ۳ سقفِ پایین‌تر پله‌ای (Lower Highs) قبل از دامپ'],
    ['hadStopHuntPre', 'SMART_MONEY', 'زدن شدوی استاپ‌هانت (Shakeout) در ۳ کندل قبل از شروع حرکت اصلی'],
    ['macdCrossAtStart', 'OSC_MACD', 'کراس و تغییر فاز هیستوگرام MACD همزمان با شروع حرکت'],
    ['btcAlignedOrCalm', 'BTC_IMPACT', 'هم‌سویی با روند بیت‌کوین یا آرام/رِنج بودن بیت‌کوین در زمان شروع'],
    ['hadMidWayFuelInjection', 'DURING_MOVE', 'تزریق انرژی و حجم مجدد (بالای ۱.۸ برابر) در میانه مسیر برای ادامه رالی'],
    ['isSustainableMove', 'POST_SUSTAIN', 'ماندگاری بالای ۵۵٪ از کل حرکت حتی تا ۶ ساعت پس از پایان پامپ/دامپ'],
    ['hadOscillatorExtremeAtEnd', 'END_SIGNAL', 'پایان حرکت با رسیدن RSI و MFI یک‌ساعته به اشباع شدید (بهترین نقطه خروج)'],
    ['hadClimaxExhaustionWick', 'END_SIGNAL', 'پایان حرکت با شدوی بلند تخلیه (Climax Wick بالای ۴۰٪ کندل)'],
  ];

  const rankedFactors = defs
    .map(([key, category, label]) => {
      const matched = moves.filter(m => m.traitFlags[key]).length;
      return { key, category, label, matched, total, frequencyPct: pct(matched, total) };
    })
    .sort((a, b) => b.frequencyPct - a.frequencyPct);

  const sessionStats = {
    ASIA: pct(moves.filter(m => m.session === 'ASIA').length, total),
    EUROPE: pct(moves.filter(m => m.session === 'EUROPE').length, total),
    US_NY: pct(moves.filter(m => m.session === 'US_NY').length, total),
    LATE_UTC: pct(moves.filter(m => m.session === 'LATE_UTC').length, total),
  };

  return {
    count: total,
    avgMovePct: round(mean(moves.map(m => m.totalMovePct)), 2),
    avgDurationH: round(mean(moves.map(m => m.durationHours)), 1),
    avgInitialEnergy: round(mean(moves.map(m => m.ignitionAndDuring.initialEnergyVol)), 2),
    avgMidEnergy: round(mean(moves.map(m => m.ignitionAndDuring.midEnergyAddedVol)), 2),
    avgRetentionPct: Math.round(mean(moves.map(m => m.endAndSustainability.retentionPct))),
    sessionStats,
    rankedFactors,
  };
}

function buildCoinSelfComparison(allMoves) {
  const byCoin = new Map();
  for (const m of allMoves) {
    const k = m.symbol + '_' + m.side;
    if (!byCoin.has(k)) byCoin.set(k, []);
    byCoin.get(k).push(m);
  }

  const profiles = [];
  for (const [, list] of byCoin.entries()) {
    if (list.length < 2) continue;
    const sample = list[0];
    const commonHabits = [];
    const checkHabit = (fn, text) => {
      const rate = pct(list.filter(fn).length, list.length);
      if (rate >= 60) commonHabits.push(text + ' (' + rate + '٪ تکرار)');
    };

    checkHabit(x => x.traitFlags.aboveVwap24AtStart, 'شروع حرکت از بالای/زیر VWAP24');
    checkHabit(x => x.traitFlags.cciBreakout100, 'انفجار با شکست ±100 در CCI');
    checkHabit(x => x.traitFlags.hadTightCompression, 'فشردگی بولینگر و TTM Squeeze قبل از حرکت');
    checkHabit(x => x.traitFlags.stealthFlowAligned, 'ورود پنهان حجم در OBV قبل از حرکت');
    checkHabit(x => x.traitFlags.hadDojiOrInsideBarPre, 'زدن کندل دوجی/Inside-Bar قبل از استارت');
    checkHabit(x => x.traitFlags.hadStopHuntPre, 'استاپ‌هانت قبل از پرواز');
    checkHabit(x => x.traitFlags.strongInitialEnergy, 'استارت با حجم بالای ۱.۸ برابر');
    checkHabit(x => x.traitFlags.hadMidWayFuelInjection, 'تزریق انرژی دوم در میانه مسیر');
    checkHabit(x => x.traitFlags.hadOscillatorExtremeAtEnd, 'خروج دقیق با اشباع RSI/MFI');

    profiles.push({
      symbol: sample.symbol,
      side: sample.side,
      occurrences: list.length,
      maxMovePct: round(Math.max(...list.map(x => x.totalMovePct)), 2),
      avgMovePct: round(mean(list.map(x => x.totalMovePct)), 2),
      avgDurationH: round(mean(list.map(x => x.durationHours)), 1),
      avgRetentionPct: Math.round(mean(list.map(x => x.endAndSustainability.retentionPct))),
      commonHabits: commonHabits.length ? commonHabits : ['شکست مومنتوم مستقیم'],
    });
  }

  return profiles.sort((a, b) => b.occurrences - a.occurrences || b.maxMovePct - a.maxMovePct);
}

export async function runPumpDumpLab(force = false) {
  try {
    if (!force) {
      const stat = await fs.stat(LAB_FILE).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 25 * 60 * 1000) {
        return JSON.parse(await fs.readFile(LAB_FILE, 'utf8'));
      }
    }

    const asOf = Date.now() / 1000;
    const [contractsRaw, tickersRaw, btcRaw1h] = await Promise.all([
      requestGate('contracts'),
      requestGate('tickers'),
      requestGate('candlesticks', { contract: 'BTC_USDT', interval: '1h', limit: 450 }),
    ]);

    const contracts = requireArray(contractsRaw, 'contracts');
    const tickers = requireArray(tickersRaw, 'tickers');
    const tickerMap = new Map(tickers.map(t => [t.contract, t]));

    const btcClosed = closedCandles(btcRaw1h, HOUR, asOf);
    const btcInd = enrichFullIndicators1H(btcClosed);
    const btcMap = new Map(btcInd.map(c => [c.time, c]));

    const topMarkets = contracts
      .filter(c => typeof c.name === 'string' && c.name.endsWith('_USDT') && isCrypto(c.name) && c.status === 'trading')
      .map(c => {
        const tk = tickerMap.get(c.name);
        return {
          symbol: c.name,
          vol: number(tk?.volume_24h_quote) || 0,
          fundingRate: number(c.funding_rate) ?? number(tk?.funding_rate) ?? 0,
        };
      })
      .filter(x => x.vol >= 1500000)
      .sort((a, b) => b.vol - a.vol)
      .slice(0, 75);

    const longPumps = [];
    const shortDumps = [];

    await mapPool(topMarkets, 6, async m => {
      try {
        const raw1h = await requestGate('candlesticks', { contract: m.symbol, interval: '1h', limit: 420 });
        const c1hRaw = closedCandles(raw1h, HOUR, asOf);
        if (c1hRaw.length < 120) return;
        const c1h = enrichFullIndicators1H(c1hRaw);
        longPumps.push(...extractMovesForSymbol(m, c1h, btcMap, 'LONG'));
        shortDumps.push(...extractMovesForSymbol(m, c1h, btcMap, 'SHORT'));
      } catch {}
    });

    longPumps.sort((a, b) => b.totalMovePct - a.totalMovePct);
    shortDumps.sort((a, b) => b.totalMovePct - a.totalMovePct);

    const report = {
      generatedAt: new Date().toISOString(),
      timeframe: '1H',
      marketsScanned: topMarkets.length,
      longSummary: summarizeTraits(longPumps, 'LONG'),
      shortSummary: summarizeTraits(shortDumps, 'SHORT'),
      coinSelfComparisons: buildCoinSelfComparison([...longPumps, ...shortDumps]).slice(0, 45),
      topLongPumps: longPumps.slice(0, 45),
      topShortDumps: shortDumps.slice(0, 45),
    };

    await fs.mkdir(path.dirname(LAB_FILE), { recursive: true });
    await fs.writeFile(LAB_FILE, JSON.stringify(report, null, 2), 'utf8');
    console.log('[1H DNA LAB]', { longPumps: longPumps.length, shortDumps: shortDumps.length });
    return report;
  } catch (error) {
    console.error('[1H DNA LAB ERROR]', error.message);
    return null;
  }
      }
