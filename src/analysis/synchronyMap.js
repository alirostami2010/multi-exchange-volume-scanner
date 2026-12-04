/**
 * synchronyMap.js
 * 
 * موتور سنجش همگامی، بتا و شتاب حرکت آلت‌کوین‌ها نسبت به بیت‌کوین.
 * این ماژول ردپای دستکاری و انباشت/توزیع چراغ‌خاموش نهنگ را با استفاده از:
 * ۱. ضریب همبستگی و بتا (Correlation & Beta)
 * ۲. توان نسبی (Relative Strength)
 * ۳. مشتق اول (Relative Velocity - سرعت حرکت نسبت به BTC)
 * ۴. مشتق دوم (Relative Acceleration - شتاب چرخش قبل از حرکت BTC)
 * ۵. الگوهای واگرایی ناامیدی (Bullish Absorption & Bearish Distribution)
 * آشکار می‌سازد.
 */

/**
 * همگام‌سازی زمانی کندل‌های آلت‌کوین و بیت‌کوین بر اساس Timestamp
 */
function alignCandleSeries(altCandles, btcCandles) {
  if (!Array.isArray(altCandles) || !Array.isArray(btcCandles) || altCandles.length === 0 || btcCandles.length === 0) {
    return { alignedAlt: [], alignedBtc: [] };
  }

  const btcMap = new Map();
  for (const c of btcCandles) {
    if (c && c.time) {
      btcMap.set(c.time, c);
    }
  }

  const alignedAlt = [];
  const alignedBtc = [];

  for (const ac of altCandles) {
    if (ac && ac.time && btcMap.has(ac.time)) {
      alignedAlt.push(ac);
      alignedBtc.push(btcMap.get(ac.time));
    }
  }

  // در صورتی که تایم‌استمپ‌ها دقیقاً مچ نشدند (اختلاف جزئی اندیکاتورها)، از تراز انتهای آرایه استفاده می‌کنیم
  if (alignedAlt.length < 10) {
    const minLen = Math.min(altCandles.length, btcCandles.length);
    return {
      alignedAlt: altCandles.slice(-minLen),
      alignedBtc: btcCandles.slice(-minLen)
    };
  }

  return { alignedAlt, alignedBtc };
}

/**
 * محاسبه بازدهی درصدی بازه به بازه
 */
function calculateReturns(candles) {
  const returns = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1].close;
    const curr = candles[i].close;
    if (prev > 0) {
      returns.push((curr - prev) / prev);
    } else {
      returns.push(0);
    }
  }
  return returns;
}

/**
 * محاسبه کوواریانس و واریانس جهت استخراج بتا و ضریب همبستگی پیرسون
 */
function calculateStats(returnsA, returnsB) {
  const n = Math.min(returnsA.length, returnsB.length);
  if (n < 5) {
    return { correlation: 0, beta: 1 };
  }

  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += returnsA[i];
    sumB += returnsB[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;

  let cov = 0;
  let varA = 0;
  let varB = 0;

  for (let i = 0; i < n; i++) {
    const diffA = returnsA[i] - meanA;
    const diffB = returnsB[i] - meanB;
    cov += diffA * diffB;
    varA += diffA * diffA;
    varB += diffB * diffB;
  }

  cov = cov / (n - 1);
  varA = varA / (n - 1);
  varB = varB / (n - 1);

  const stdA = Math.sqrt(varA);
  const stdB = Math.sqrt(varB);

  const correlation = (stdA > 0 && stdB > 0) ? Math.max(-1, Math.min(1, cov / (stdA * stdB))) : 0;
  const beta = varB > 0.0000001 ? cov / varB : 1;

  return { correlation, beta };
}

/**
 * محاسبه منحنی قدرت نسبی، سرعت (مشتق اول) و شتاب (مشتق دوم)
 */
function calculateRelativeDynamics(alignedAlt, alignedBtc) {
  const n = alignedAlt.length;
  if (n < 6) {
    return {
      relativeStrength: 0,
      relativeVelocity: 0,
      relativeAcceleration: 0,
      rsSeries: []
    };
  }

  const baseAlt = alignedAlt[0].close || 1;
  const baseBtc = alignedBtc[0].close || 1;

  const rsSeries = [];
  for (let i = 0; i < n; i++) {
    const altPerf = alignedAlt[i].close / baseAlt;
    const btcPerf = alignedBtc[i].close / baseBtc;
    const rs = btcPerf > 0 ? (altPerf / btcPerf) - 1 : 0;
    rsSeries.push(rs);
  }

  const currentRS = rsSeries[rsSeries.length - 1];

  // مشتق اول: سرعت تغییر قدرت نسبی در ۳ کندل اخیر
  const lookback = Math.min(4, rsSeries.length - 1);
  const recentRS = rsSeries[rsSeries.length - 1];
  const priorRS = rsSeries[rsSeries.length - 1 - lookback];
  const relativeVelocity = (recentRS - priorRS) / lookback;

  // مشتق دوم: شتاب چرخش (آیا شیب در حال مثبت شدن است؟)
  let relativeAcceleration = 0;
  if (rsSeries.length >= 8) {
    const midRS = rsSeries[rsSeries.length - 1 - Math.floor(lookback / 2)];
    const v1 = (midRS - priorRS) / (lookback / 2);
    const v2 = (recentRS - midRS) / (lookback / 2);
    relativeAcceleration = v2 - v1;
  }

  return {
    relativeStrength: currentRS * 100, // تبدیل به درصد
    relativeVelocity: relativeVelocity * 100,
    relativeAcceleration: relativeAcceleration * 100,
    rsSeries
  };
}

/**
 * تشخیص الگوهای واگرایی ساختاری نهنگ (Whale Divergence Traps)
 */
function detectWhaleDivergence(alignedAlt, alignedBtc, dynamics, btcPhase) {
  const n = alignedAlt.length;
  if (n < 12) {
    return {
      detected: false,
      type: null,
      strength: 0,
      description: 'داده کافی برای تحلیل واگرایی وجود ندارد',
      evidence: []
    };
  }

  const evidence = [];
  let detected = false;
  let type = null;
  let strength = 0;

  // بررسی رفتار ۶ کندل اخیر در مقایسه با ۶ کندل قبل‌تر
  const btcRecentLow = Math.min(...alignedBtc.slice(-6).map(c => c.low));
  const btcPriorLow = Math.min(...alignedBtc.slice(-12, -6).map(c => c.low));
  const btcRecentHigh = Math.max(...alignedBtc.slice(-6).map(c => c.high));
  const btcPriorHigh = Math.max(...alignedBtc.slice(-12, -6).map(c => c.high));

  const altRecentLow = Math.min(...alignedAlt.slice(-6).map(c => c.low));
  const altPriorLow = Math.min(...alignedAlt.slice(-12, -6).map(c => c.low));
  const altRecentHigh = Math.max(...alignedAlt.slice(-6).map(c => c.high));
  const altPriorHigh = Math.max(...alignedAlt.slice(-12, -6).map(c => c.high));

  const btcDropRatio = (btcRecentLow - btcPriorLow) / (btcPriorLow || 1);
  const altDropRatio = (altRecentLow - altPriorLow) / (altPriorLow || 1);

  // ۱. جذب گاوی در اوج ناامیدی (Bullish Absorption)
  // بیت‌کوین کف جدید زده، اما آلت‌کوین کف خود را حفظ کرده یا کف بالاتر ساخته و شتاب به مثبت چرخیده است
  const btcMadeLowerLow = btcDropRatio < -0.004; // افت محسوس بیت‌کوین
  const altRefusedLowerLow = altDropRatio >= -0.001; // آلت‌کوین حاضر به ریختن نشده

  if (btcMadeLowerLow && altRefusedLowerLow && dynamics.relativeAcceleration > 0) {
    detected = true;
    type = 'BULLISH_ABSORPTION';
    strength = 88;
    evidence.push('بیت‌کوین کف جدید زد اما این ارز کف خود را مقتدرانه حفظ کرد (انباشت مخفی نهنگ)');
    evidence.push(`شتاب چرخش نسبی مثبت شد (+${dynamics.relativeAcceleration.toFixed(3)}%)`);

    // بررسی سایه پایینی (خرید در کف‌های ترسوها)
    const last3Alt = alignedAlt.slice(-3);
    const hasLowerWicks = last3Alt.some(c => {
      const body = Math.abs(c.close - c.open);
      const lowerWick = Math.min(c.open, c.close) - c.low;
      return lowerWick > body * 0.8 && lowerWick > 0;
    });

    if (hasLowerWicks) {
      strength += 7;
      evidence.push('سفارشات فروش فروشندگان خرد در انتهای سایه‌های پایینی بلعیده شد');
    }
  }

  // ۲. توزیع خرسی در هیجان صعودی (Bearish Distribution)
  // بیت‌کوین سقف جدید زده ولی آلت‌کوین رمقی برای سقف زدن ندارد و شتاب منفی است
  const btcMadeHigherHigh = (btcRecentHigh - btcPriorHigh) / (btcPriorHigh || 1) > 0.004;
  const altFailedHigherHigh = (altRecentHigh - altPriorHigh) / (altPriorHigh || 1) <= 0.001;

  if (btcMadeHigherHigh && altFailedHigherHigh && dynamics.relativeAcceleration < 0) {
    detected = true;
    type = 'BEARISH_DISTRIBUTION';
    strength = 85;
    evidence.push('بیت‌کوین سقف جدید ثبت کرد اما خریداران این ارز حاضر به پرداخت قیمت بالاتر نشدند');
    evidence.push(`شتاب خروج پول منفی شد (${dynamics.relativeAcceleration.toFixed(3)}%)`);
  }

  // ۳. حرکت چراغ‌خاموش در رِنج بیت‌کوین (Decoupled Mark-up)
  // بیت‌کوین درجا می‌زند یا بی‌رمق است، اما این ارز بی‌صدا شروع به شتاب‌گیری کرده است
  const btcFlat = Math.abs((alignedBtc[alignedBtc.length - 1].close - alignedBtc[0].close) / alignedBtc[0].close) < 0.008;
  if (btcFlat && dynamics.relativeVelocity > 0.15 && dynamics.relativeAcceleration > 0.05) {
    detected = true;
    type = 'DECOUPLED_IGNITION';
    strength = 82;
    evidence.push('بیت‌کوین در رکود به سر می‌برد اما شتاب و سرعت مستقل این ارز به سمت بالا فعال شده است');
  }

  return {
    detected,
    type,
    strength: Math.min(100, strength),
    description: detected 
      ? (type === 'BULLISH_ABSORPTION' ? 'جذب سفارشات فروش در کف ناامیدی' : type === 'BEARISH_DISTRIBUTION' ? 'توزیع مخفی در سقف' : 'پرتاب شتاب‌دار مستقل')
      : 'همگام با مومنتوم خنثی',
    evidence
  };
}

/**
 * تابع اصلی جهت تحلیل کامل همگامی یک ارز با بیت‌کوین
 * 
 * @param {Array} altCandles کندل‌های آلت‌کوین
 * @param {Array} btcCandles کندل‌های بیت‌کوین
 * @param {Object} btcAnalysis خروجی تحلیل btcCommander
 * @returns {Object} ماتریس رفتار نهنگ
 */
export function analyzeSynchrony(altCandles, btcCandles, btcAnalysis = null) {
  const { alignedAlt, alignedBtc } = alignCandleSeries(altCandles, btcCandles);

  if (alignedAlt.length < 10 || alignedBtc.length < 10) {
    return {
      correlation: 0,
      beta: 1,
      relativeStrength: 0,
      relativeVelocity: 0,
      relativeAcceleration: 0,
      whaleDivergence: {
        detected: false,
        type: null,
        strength: 0,
        description: 'داده کافی نیست',
        evidence: []
      },
      holdingFloorWhileBtcDumps: false,
      readyForPump: false,
      syncScore: 50
    };
  }

  const returnsAlt = calculateReturns(alignedAlt);
  const returnsBtc = calculateReturns(alignedBtc);
  const { correlation, beta } = calculateStats(returnsAlt, returnsBtc);
  const dynamics = calculateRelativeDynamics(alignedAlt, alignedBtc);
  const btcPhase = btcAnalysis ? btcAnalysis.phase : 'RANGE';
  const whaleDiv = detectWhaleDivergence(alignedAlt, alignedBtc, dynamics, btcPhase);

  // بررسی وضعیت خاص: آیا در جریان آخرین لگ ریزشی بیت‌کوین، این ارز در حال مقاومت در کف بوده؟
  const lastBtcCandle = alignedBtc[alignedBtc.length - 1];
  const lastAltCandle = alignedAlt[alignedAlt.length - 1];
  const btcRecentReturn = (lastBtcCandle.close - alignedBtc[Math.max(0, alignedBtc.length - 4)].close) / alignedBtc[Math.max(0, alignedBtc.length - 4)].close;
  const altRecentReturn = (lastAltCandle.close - alignedAlt[Math.max(0, alignedAlt.length - 4)].close) / alignedAlt[Math.max(0, alignedAlt.length - 4)].close;

  const holdingFloorWhileBtcDumps = btcRecentReturn < -0.005 && altRecentReturn >= -0.001;
  const readyForPump = (whaleDiv.type === 'BULLISH_ABSORPTION' || (holdingFloorWhileBtcDumps && dynamics.relativeAcceleration > 0));

  // امتیاز ترکیبی همگامی (Sync Score: 0 تا 100)
  let syncScore = 50;
  if (readyForPump) syncScore += 30;
  if (dynamics.relativeAcceleration > 0) syncScore += 10;
  if (correlation < 0.7 && dynamics.relativeStrength > 0) syncScore += 10; // استقلال و برتری

  return {
    correlation: Number(correlation.toFixed(3)),
    beta: Number(beta.toFixed(3)),
    relativeStrength: Number(dynamics.relativeStrength.toFixed(2)),
    relativeVelocity: Number(dynamics.relativeVelocity.toFixed(4)),
    relativeAcceleration: Number(dynamics.relativeAcceleration.toFixed(4)),
    whaleDivergence: whaleDiv,
    holdingFloorWhileBtcDumps,
    readyForPump,
    syncScore: Math.min(100, Math.max(0, syncScore))
  };
}
