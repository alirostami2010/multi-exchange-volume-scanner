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
const pct = (c, t) => (t > 0 ? Math.round((c / t) * 100) : 0);

function getBtcContext(btcMap, c1h, idx, len) {
  const b0 = btcMap.get(c1h[idx]?.time);
  const bPre = btcMap.get(c1h[Math.max(0, idx - 6)]?.time);
  const bEnd = btcMap.get(c1h[Math.min(c1h.length - 1, idx + len - 1)]?.time);
  if (!b0) return { regimeAtStart: 'NEUTRAL', btcMoveDuringPct: 0, btcPre6hPct: 0, btcStoppedIt: false };

  const regimeAtStart = b0.close > b0.ema50 ? 'BULLISH' : b0.close < b0.ema50 ? 'BEARISH' : 'NEUTRAL';
  const btcPre6hPct = bPre ? round(((b0.close - bPre.close) / bPre.close) * 100, 2) : 0;
  const btcMoveDuringPct = bEnd ? round(((bEnd.close - b0. open) / b0.open) * 100, 2) : 0;
  const bAfter = btcMap.get(c1h[Math.min(c1h.length - 1, idx + len)]?.time);
  const btcEndShock = bAfter && bEnd ? ((bAfter.close - bEnd.close) / bEnd.close) * 100 : 0;

  return {
    regimeAtStart,
    btcPre6hPct,
    btcMoveDuringPct,
    btcCalmBefore: Math.abs(btcPre6hPct) <= 1.2,
    btcStoppedIt: Math.abs(btcEndShock) >= 0.85,
  };
}

function extractMovesForSymbol(symbol, c1h, btcMap, side) {
  const long = side === 'LONG';
  const moves = [];
  let i = 24;

  while (i < c1h.length - 8) {
    const startCandle = c1h[i];
    const atr = startCandle.atr || startCandle.close * 0.015;
    const isDir = c => (long ? c.close > c.open : c.close < c.open);
    const move1h = long
      ? ((startCandle.high - startCandle.open) / startCandle.open) * 100
      : ((startCandle.open - startCandle.low) / startCandle.open) * 100;

    if (!isDir(startCandle) || move1h < 1.8) {
      i++;
      continue;
    }

    let endIdx = i;
    let peakPrice = long ? startCandle.high : startCandle.low;
    let pauseUsed = false;

    for (let j = i + 1; j < Math.min(c1h.length - 6, i + 10); j++) {
      const cj = c1h[j];
      const extendsPeak = long ? cj.high > peakPrice : cj.low < peakPrice;
      if (extendsPeak) {
        peakPrice = long ? cj.high : cj.low;
        endIdx = j;
        pauseUsed = false;
      } else if (!pauseUsed && (long ? cj.close >= startCandle.open : cj.close <= startCandle.open)) {
        pauseUsed = true;
      } else {
        break;
      }
    }

    const totalMovePct = long
      ? ((peakPrice - startCandle.open) / startCandle.open) * 100
      : ((startCandle.open - peakPrice) / startCandle.open) * 100;
    const moveInAtr = (Math.abs(peakPrice - startCandle.open)) / atr;

    // فقط پامپ‌ها و دامپ‌های سنگین و واقعی ۱ ساعته (حداقل 6.5% یا 3.8 برابر ATR)
    if (totalMovePct < 6.5 && moveInAtr < 3.8) {
      i++;
      continue;
    }

    const durationHours = endIdx - i + 1;
    const preGradual = c1h.slice(i - 15, i - 3);
    const preImmediate = c1h.slice(i - 3, i);
    const waveCandles = c1h.slice(i, endIdx + 1);
    const postCandles = c1h.slice(endIdx + 1, endIdx + 7);
    const peakCandle = c1h[endIdx];

    // فاز ۱: رفتار تدریجی قبل از شروع (۱۲ تا ۳ ساعت قبل)
    const preRanges = preGradual.map(c => (c.high - c.low) / c.close);
    const baseRange = (atr / startCandle.close) || 0.015;
    const compressionRatio = round(mean(preRanges) / baseRange, 2);
    const hadTightCompression = compressionRatio <= 0.85;

    const greenVol = preGradual.filter(c => c.close > c.open).reduce((s, c) => s + (c.volumeRatio || 1), 0);
    const redVol = preGradual.filter(c => c.close < c.open).reduce((s, c) => s + (c.volumeRatio || 1), 0);
    const stealthAccumulation = long ? greenVol >= redVol * 1.15 : redVol >= greenVol * 1.15;
    const preDriftPct = round(((preGradual.at(-1).close - preGradual[0].open) / preGradual[0].open) * 100, 2);

    // فاز ۲: رفتار لحظه قبل از شروع (۳ ساعت آخر قبل از استارت)
    const boxLow = Math.min(...preGradual.map(c => c.low));
    const boxHigh = Math.max(...preGradual.map(c => c.high));
    const hadStopHuntPre = long
      ? preImmediate.some(c => c.low < boxLow && c.close >= boxLow * 0.998)
      : preImmediate.some(c => c.high > boxHigh && c.close <= boxHigh * 1.002);
    const volumeDryUpPre = preImmediate.some(c => (c.volumeRatio || 1) <= 0.72);
    const emaAlignedPre = long ? preImmediate.at(-1).ema20 >= preImmediate.at(-1).ema50 * 0.995 : preImmediate.at(-1).ema20 <= preImmediate.at(-1).ema50 * 1.005;
    const rsiBeforeStart = round(preImmediate.at(-1).rsi || 50, 1);

    // فاز ۳: شروع حرکت، انرژی اولیه و انرژی اضافه‌شده در مسیر
    const initialEnergyVol = round(startCandle.volumeRatio || 1, 2);
    const initialCandleMovePct = round(
      (Math.abs(startCandle.close - startCandle.open) / startCandle.open) * 100,
      2
    );
    const midCandles = waveCandles.slice(1);
    const midEnergyAddedVol = midCandles.length
      ? round(Math.max(...midCandles.map(c => c.volumeRatio || 1)), 2)
      : 0;
    const hadMidWayFuelInjection = durationHours >= 2 && midEnergyAddedVol >= 1.8;
    const broke20hStructureAtStart = long ? startCandle.close > boxHigh : startCandle.close < boxLow;

    // فاز ۴: پایان حرکت، دلایل اتمام و میزان ماندگاری (Sustainability)
    const pkRange = peakCandle.high - peakCandle.low;
    const climaxWick = pkRange > 0
      ? (long ? peakCandle.high - Math.max(peakCandle.open, peakCandle.close) : Math.min(peakCandle.open, peakCandle.close) - peakCandle.low) / pkRange
      : 0;
    const hadClimaxExhaustionWick = climaxWick >= 0.42;
    const peakRsi = round(peakCandle.rsi || 50, 1);
    const hadRsiExtremeAtEnd = long ? peakRsi >= 74 : peakRsi <= 26;
    const hadVolumeDivergenceAtEnd = durationHours >= 3 && (peakCandle.volumeRatio || 1) < initialEnergyVol * 0.75;

    const priceAfter6h = postCandles.at(-1)?.close ?? peakCandle.close;
    const retainedMove = long ? priceAfter6h - startCandle.open : startCandle.open - priceAfter6h;
    const retentionPct = Math.max(0, Math.min(100, Math.round((retainedMove / Math.abs(peakPrice - startCandle.open)) * 100)));
    const isSustainableMove = retentionPct >= 55;

    const btcCtx = getBtcContext(btcMap, c1h, i, durationHours);
    const coinAlphaVsBtc = round((long ? totalMovePct - btcCtx.btcMoveDuringPct : totalMovePct + btcCtx.btcMoveDuringPct), 2);

    const startReasons = [
      hadTightCompression ? 'فشردگی فنر قیمت (Squeeze)' : null,
      stealthAccumulation ? (long ? 'انباشت خزنده و نامحسوس حجم خرید' : 'توزیع خزنده حجم فروش') : null,
      hadStopHuntPre ? 'شکار استاپ‌هانت (Shakeout) قبل از حرکت' : null,
      volumeDryUpPre ? 'خشک شدن حجم مخالف قبل از انفجار' : null,
      broke20hStructureAtStart ? 'شکست سقف/کف ۲۰ ساعته در کندل اول' : null,
    ].filter(Boolean);

    const endReasons = [
      hadClimaxExhaustionWick ? 'شدوی بلند تخلیه نهنگ‌ها در قله/کف' : null,
      hadRsiExtremeAtEnd ? 'اشباع شدید RSI (' + peakRsi + ') در تایم ۱ ساعته' : null,
      hadVolumeDivergenceAtEnd ? 'واگرایی و افت حجم در کندل آخر' : null,
      btcCtx.btcStoppedIt ? 'ضربه و چرخش ناگهانی بیت‌کوین' : null,
    ].filter(Boolean);

    moves.push({
      symbol,
      side,
      startTime: new Date(startCandle.time * 1000).toISOString(),
      durationHours,
      totalMovePct: round(totalMovePct, 2),
      moveInAtr: round(moveInAtr, 1),
      preGradual: { compressionRatio, hadTightCompression, stealthAccumulation, preDriftPct },
      preImmediate: { hadStopHuntPre, volumeDryUpPre, emaAlignedPre, rsiBeforeStart },
      ignitionAndDuring: {
        initialEnergyVol,
        initialCandleMovePct,
        midEnergyAddedVol,
        hadMidWayFuelInjection,
        broke20hStructureAtStart,
      },
      endAndSustainability: {
        peakRsi,
        hadClimaxExhaustionWick,
        hadRsiExtremeAtEnd,
        hadVolumeDivergenceAtEnd,
        retentionPct,
        isSustainableMove,
      },
      btcContext: { ...btcCtx, coinAlphaVsBtc },
      startReasons: startReasons.length ? startReasons : ['ورود ناگهانی سفارش مارکت'],
      endReasons: endReasons.length ? endReasons : ['سیو سود طبیعی در مقاومت/حمایت'],
      traitFlags: {
        hadTightCompression,
        stealthAccumulation,
        hadStopHuntPre,
        volumeDryUpPre,
        emaAlignedPre,
        rsiSweetSpotPre: long ? rsiBeforeStart >= 45 && rsiBeforeStart <= 65 : rsiBeforeStart >= 35 && rsiBeforeStart <= 55,
        strongInitialEnergy: initialEnergyVol >= 1.8,
        broke20hStructureAtStart,
        hadMidWayFuelInjection,
        hadClimaxExhaustionWick,
        hadRsiExtremeAtEnd,
        isSustainableMove,
        btcAlignedOrCalm: (long ? btcCtx.regimeAtStart !== 'BEARISH' : btcCtx.regimeAtStart !== 'BULLISH') || btcCtx.btcCalmBefore,
      },
    });

    i = endIdx + 3;
  }

  return moves;
}

function summarizeTraits(moves, side) {
  const total = moves.length;
  if (!total) return { count: 0, avgMovePct: 0, avgDurationH: 0, avgInitialEnergy: 0, avgRetentionPct: 0, rankedFactors: [] };

  const defs = [
    ['broke20hStructureAtStart', 'PHASE_3_START', 'شکست سقف/کف ۲۰ ساعته در همان کندل اول شروع حرکت'],
    ['strongInitialEnergy', 'PHASE_3_START', 'انرژی اولیه انفجاری (حجم کندل اول بالای ۱.۸ برابر میانگین)'],
    ['emaAlignedPre', 'PHASE_2_SETUP', 'هم‌جهت بودن EMA20 و EMA50 قبل از شروع حرکت'],
    ['rsiSweetSpotPre', 'PHASE_2_SETUP', side === 'LONG' ? 'قرار داشتن RSI بین ۴۵ تا ۶۵ قبل از استارت (نه اشباع، نه مرده)' : 'قرار داشتن RSI بین ۳۵ تا ۵۵ قبل از شروع ریزش'],
    ['hadTightCompression', 'PHASE_1_PRE', 'فشردگی فنر قیمت و کاهش نوسان طی ۱۲ ساعت قبل از حرکت'],
    ['stealthAccumulation', 'PHASE_1_PRE', side === 'LONG' ? 'انباشت خزنده (برتری حجم کندل‌های سبز در ۱۲ ساعت قبل)' : 'توزیع خزنده (برتری حجم کندل‌های قرمز در ۱۲ ساعت قبل)'],
    ['volumeDryUpPre', 'PHASE_2_SETUP', 'خشک شدن حجم فروشندگان/خریداران در ۳ ساعت قبل از انفجار'],
    ['hadStopHuntPre', 'PHASE_2_SETUP', 'زدن استاپ‌هانت (Shakeout) در ۳ کندل قبل از شروع حرکت اصلی'],
    ['btcAlignedOrCalm', 'BTC_IMPACT', 'هم‌سویی با روند بیت‌کوین یا آرام/رِنج بودن بیت‌کوین هنگام شروع'],
    ['hadMidWayFuelInjection', 'PHASE_3_DURING', 'تزریق انرژی و حجم مجدد (بالای ۱.۸ برابر) در میانه مسیر'],
    ['isSustainableMove', 'PHASE_4_END', 'ماندگاری بالای ۵۵٪ از حرکت تا ۶ ساعت پس از پایان پامپ/دامپ'],
    ['hadClimaxExhaustionWick', 'PHASE_4_END', 'پایان حرکت با شدوی بلند تخلیه نقدینگی (نشانه خروج به‌موقع)'],
    ['hadRsiExtremeAtEnd', 'PHASE_4_END', 'پایان حرکت با رسیدن RSI یک‌ساعته به ناحیه اشباع شدید (+74 / -26)'],
  ];

  const rankedFactors = defs
    .map(([key, phase, label]) => {
      const matched = moves.filter(m => m.traitFlags[key]).length;
      return { key, phase, label, matched, total, frequencyPct: pct(matched, total) };
    })
    .sort((a, b) => b.frequencyPct - a.frequencyPct);

  return {
    count: total,
    avgMovePct: round(mean(moves.map(m => m.totalMovePct)), 2),
    avgDurationH: round(mean(moves.map(m => m.durationHours)), 1),
    avgInitialEnergy: round(mean(moves.map(m => m.ignitionAndDuring.initialEnergyVol)), 2),
    avgMidEnergy: round(mean(moves.map(m => m.ignitionAndDuring.midEnergyAddedVol)), 2),
    avgRetentionPct: Math.round(mean(moves.map(m => m.endAndSustainability.retentionPct))),
    rankedFactors,
  };
}

// مقایسه تمام پامپ‌ها/دامپ‌های یک ارز با خودش برای کشف عادت شخصی آن ارز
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
      if (rate >= 65) commonHabits.push(text + ' (' + rate + '٪ تکرار)');
    };

    checkHabit(x => x.traitFlags.hadTightCompression, 'جمع شدن فنر قیمت قبل از حرکت');
    checkHabit(x => x.traitFlags.stealthAccumulation, 'ورود خزنده حجم قبل از استارت');
    checkHabit(x => x.traitFlags.hadStopHuntPre, 'زدن استاپ‌هانت قبل از پرواز');
    checkHabit(x => x.traitFlags.strongInitialEnergy, 'استارت با انفجار حجم بالای ۱.۸x');
    checkHabit(x => x.traitFlags.hadMidWayFuelInjection, 'تزریق انرژی مجدد در میانه راه');
    checkHabit(x => x.traitFlags.isSustainableMove, 'ماندگاری بالای حرکت پس از اتمام');

    profiles.push({
      symbol: sample.symbol,
      side: sample.side,
      occurrences: list.length,
      maxMovePct: round(Math.max(...list.map(x => x.totalMovePct)), 2),
      avgMovePct: round(mean(list.map(x => x.totalMovePct)), 2),
      avgDurationH: round(mean(list.map(x => x.durationHours)), 1),
      avgRetentionPct: Math.round(mean(list.map(x => x.endAndSustainability.retentionPct))),
      commonHabits: commonHabits.length ? commonHabits : ['شکست مستقیم ساختار با مومنتوم'],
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
    const btcInd = indicators(btcClosed);
    const btcMap = new Map(btcInd.map(c => [c.time, c]));

    const topMarkets = contracts
      .filter(c => typeof c.name === 'string' && c.name.endsWith('_USDT') && isCrypto(c.name) && c.status === 'trading')
      .map(c => ({ symbol: c.name, vol: number(tickerMap.get(c.name)?.volume_24h_quote) || 0 }))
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
        const c1h = indicators(c1hRaw);
        longPumps.push(...extractMovesForSymbol(m.symbol, c1h, btcMap, 'LONG'));
        shortDumps.push(...extractMovesForSymbol(m.symbol, c1h, btcMap, 'SHORT'));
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
      coinSelfComparisons: buildCoinSelfComparison([...longPumps, ...shortDumps]).slice(0, 40),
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
