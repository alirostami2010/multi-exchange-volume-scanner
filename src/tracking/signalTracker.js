/**
 * src/tracking/signalTracker.js
 * --------------------------------------------------------------------------------
 * 15m/5m Scalp Sniper Tracker (ESM Standard)
 * - Single TP execution (100% Cash out)
 * - Strict 5m Structural Invalidation Stop Loss
 * - Live 5m BTC Adverse/Strength Correlation Engine
 * - Persian Chronological Event Timeline Logging
 * --------------------------------------------------------------------------------
 */

import fs from 'fs';
import path from 'path';
import axios from 'axios';

export class SignalTracker {
  constructor(telegramService = null) {
    this.telegramService = telegramService;
    this.dataDir = path.join(process.cwd(), 'data');
    this.activeSignalsFile = path.join(this.dataDir, 'active-signals.json');
    this.historySignalsFile = path.join(this.dataDir, 'signal-history.json');

    this.gateFuturesBase = 'https://api.gateio.ws/api/v4/futures/usdt';
    this.ensureDirectoryExists(this.dataDir);
    this.activeSignals = this.loadArraySafely(this.activeSignalsFile);
  }

  ensureDirectoryExists(dir) {
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        console.error(`[Tracker] Error creating directory ${dir}:`, err.message);
      }
    }
  }

  getPersianDateTime(date = new Date()) {
    try {
      const formatter = new Intl.DateTimeFormat('fa-IR', {
        timeZone: 'Asia/Tehran',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
      return formatter.format(date);
    } catch {
      return date.toISOString().replace('T', ' ').substring(0, 19);
    }
  }

  loadArraySafely(filePath) {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf-8').trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.signals)) return parsed.signals;
      if (parsed && typeof parsed === 'object') return Object.values(parsed);
      return [];
    } catch (err) {
      console.warn(`[Tracker] Warning loading ${filePath}: ${err.message}. Initializing empty array.`);
      return [];
    }
  }

  saveArraySafely(filePath, data) {
    try {
      const cleanData = Array.isArray(data) ? data : [];
      const tempPath = `${filePath}.tmp_${Date.now()}`;
      fs.writeFileSync(tempPath, JSON.stringify(cleanData, null, 2), 'utf-8');
      fs.renameSync(tempPath, filePath);
      return true;
    } catch (err) {
      console.error(`[Tracker] Critical write error for ${filePath}:`, err.message);
      return false;
    }
  }

  addTimelineEvent(signal, eventType, title, description, extra = {}) {
    if (!signal.timeline) {
      signal.timeline = [];
    }
    const event = {
      id: `evt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      timestamp: Date.now(),
      timeFa: this.getPersianDateTime(),
      type: eventType,
      title,
      description,
      ...extra
    };
    signal.timeline.push(event);
    console.log(`[Timeline][${signal.symbol}] ${title} -> ${description}`);
    return event;
  }

  async fetchAllTickers() {
    try {
      const res = await axios.get(`${this.gateFuturesBase}/tickers`, { timeout: 8000 });
      const tickerMap = new Map();
      if (Array.isArray(res.data)) {
        for (const item of res.data) {
          const sym = item.contract || item.symbol || item.name;
          if (sym) {
            tickerMap.set(sym, {
              last: parseFloat(item.last || '0'),
              high24h: parseFloat(item.high_24h || '0'),
              low24h: parseFloat(item.low_24h || '0')
            });
          }
        }
      }
      return tickerMap;
    } catch (err) {
      console.error('[Tracker] Error fetching tickers from Gate.io:', err.message);
      return new Map();
    }
  }

  async fetchBtc5mState() {
    try {
      const res = await axios.get(`${this.gateFuturesBase}/candlesticks`, {
        params: {
          contract: 'BTC_USDT',
          interval: '5m',
          limit: 3
        },
        timeout: 6000
      });

      if (!Array.isArray(res.data) || res.data.length < 2) {
        return { isDrop: false, isPump: false, changePercent: 0 };
      }

      // Gate candles: [t, v, c, h, l, o]
      const latest = res.data[res.data.length - 1];
      const open = parseFloat(latest.o || latest[5] || '0');
      const close = parseFloat(latest.c || latest[2] || '0');
      const high = parseFloat(latest.h || latest[3] || '0');
      const low = parseFloat(latest.l || latest[4] || '0');

      if (open <= 0) return { isDrop: false, isPump: false, changePercent: 0 };

      const changePercent = ((close - open) / open) * 100;
      const isDrop = changePercent <= -0.32;
      const isPump = changePercent >= 0.32;

      return {
        isDrop,
        isPump,
        changePercent: parseFloat(changePercent.toFixed(2)),
        open,
        close,
        high,
        low
      };
    } catch (err) {
      console.warn('[Tracker] Could not fetch live BTC 5m state:', err.message);
      return { isDrop: false, isPump: false, changePercent: 0 };
    }
  }

  async addNewSignal(newSignal) {
    const activeSignals = this.loadArraySafely(this.activeSignalsFile);

    // Prevent duplicate signals for the same symbol while active
    const exists = activeSignals.some(s => s.symbol === newSignal.symbol && ['PENDING_ENTRY', 'ACTIVE', 'SUSPENDED'].includes(s.status));
    if (exists) {
      console.log(`[Tracker] Active setup already tracked for ${newSignal.symbol}. Skipping duplicate.`);
      return false;
    }

    activeSignals.push(newSignal);
    this.saveArraySafely(this.activeSignalsFile, activeSignals);
    this.activeSignals = activeSignals;
    console.log(`[Tracker] New scalp sniper setup successfully added: ${newSignal.symbol} (${newSignal.type})`);
    return true;
  }

  async trackActiveSignals() {
    const activeSignals = this.loadArraySafely(this.activeSignalsFile);
    if (activeSignals.length === 0) {
      console.log('[Tracker] No active scalp signals in tracking queue.');
      return;
    }

    console.log(`[Tracker] Evaluating ${activeSignals.length} active scalp sniper signals...`);
    const [tickerMap, btc5mState] = await Promise.all([
      this.fetchAllTickers(),
      this.fetchBtc5mState()
    ]);

    const historySignals = this.loadArraySafely(this.historySignalsFile);
    const updatedActiveList = [];
    const now = Date.now();

    for (const signal of activeSignals) {
      const ticker = tickerMap.get(signal.symbol);
      if (!ticker || !ticker.last) {
        console.warn(`[Tracker] Live price unavailable for ${signal.symbol}. Retaining position.`);
        updatedActiveList.push(signal);
        continue;
      }

      const currentPrice = ticker.last;
      const isLong = signal.type === 'LONG';
      const ageMinutes = Math.round((now - (signal.createdAt || now)) / 60000);

      // -------------------------------------------------------------
      // 1. STATE: PENDING_ENTRY
      // -------------------------------------------------------------
      if (signal.status === 'PENDING_ENTRY') {
        const enteredZone = isLong
          ? (currentPrice <= signal.entryMax && currentPrice >= signal.sl)
          : (currentPrice >= signal.entryMin && currentPrice <= signal.sl);

        // Check if price bypassed entry zone and directly hit TP (Missed Entry)
        const hitTpPrematurely = isLong
          ? currentPrice >= signal.singleTp
          : currentPrice <= signal.singleTp;

        if (hitTpPrematurely) {
          signal.status = 'MISSED_ENTRY';
          signal.closedAt = now;
          signal.closedTimeFa = this.getPersianDateTime();
          this.addTimelineEvent(
            signal,
            'MISSED_ENTRY',
            'عدم فعال‌سازی و فرار قیمت به سمت تارگت',
            `قیمت بدون پولبک به محدوده ورود (${signal.entryMin} - ${signal.entryMax})، مستقیماً به تارگت رسید. سیگنال منقضی شد تا از ورود هیجانی در اوج جلوگیری شود.`,
            { triggerPrice: currentPrice }
          );

          if (this.telegramService && typeof this.telegramService.sendMissedEntryAlert === 'function') {
            await this.telegramService.sendMissedEntryAlert(signal);
          }

          historySignals.unshift(signal);
          continue;
        }

        // If price reached the designated sniper entry range
        if (enteredZone) {
          signal.status = 'ACTIVE';
          signal.isFilled = true;
          signal.fillPrice = currentPrice;
          signal.filledAt = now;
          signal.filledTimeFa = this.getPersianDateTime();

          this.addTimelineEvent(
            signal,
            'ENTRY_FILLED',
            'فعال‌سازی شکارچی در باکس ورود',
            `اوردر با موفقیت در نرخ ${currentPrice} فعال شد. موقعیت در قالب اسکالپ ۱۵/۵ دقیقه در جریان است.`,
            { fillPrice: currentPrice }
          );

          if (this.telegramService && typeof this.telegramService.sendScalpEntryAlert === 'function') {
            await this.telegramService.sendScalpEntryAlert(signal);
          }

          updatedActiveList.push(signal);
          continue;
        }

        // Invalidation before entry: touched SL without entering
        const invalidBeforeEntry = isLong
          ? currentPrice <= signal.sl
          : currentPrice >= signal.sl;

        if (invalidBeforeEntry) {
          signal.status = 'CANCELLED_PRE_ENTRY';
          signal.closedAt = now;
          signal.closedTimeFa = this.getPersianDateTime();

          this.addTimelineEvent(
            signal,
            'PRE_ENTRY_INVALIDATED',
            'شکست زودهنگام کف/سقف ساختاری',
            `قیمت پیش از ورود تثبیت‌شده، حد ابطال ساختاری (${signal.sl}) را لمس کرد. معامله به طور خودکار لغو شد.`,
            { triggerPrice: currentPrice }
          );

          historySignals.unshift(signal);
          continue;
        }

        // Entry expiration: pending for more than 120 minutes without fill
        if (ageMinutes > 120) {
          signal.status = 'EXPIRED_ENTRY_TIMEOUT';
          signal.closedAt = now;
          signal.closedTimeFa = this.getPersianDateTime();

          this.addTimelineEvent(
            signal,
            'ENTRY_TIMEOUT',
            'انقضای زمان ورود (Timeout)',
            'پس از ۲ ساعت توقف و عدم تکمیل باکس ورود، جهت حفظ سرمایه از گردونه معاملات فعال خارج شد.',
            { currentPrice }
          );

          historySignals.unshift(signal);
          continue;
        }

        // Retain pending
        updatedActiveList.push(signal);
        continue;
      }

      // -------------------------------------------------------------
      // 2. STATE: ACTIVE or SUSPENDED
      // -------------------------------------------------------------
      const fillPrice = signal.fillPrice || (isLong ? signal.entryMax : signal.entryMin);
      const rawPriceChange = isLong
        ? ((currentPrice - fillPrice) / fillPrice) * 100
        : ((fillPrice - currentPrice) / fillPrice) * 100;

      const pnlPercent = parseFloat(rawPriceChange.toFixed(2));
      const leveragedGain10x = parseFloat((pnlPercent * 10).toFixed(1));

      // A) SINGLE TP HIT -> 100% Cash Out
      const isTpHit = isLong
        ? currentPrice >= signal.singleTp
        : currentPrice <= signal.singleTp;

      if (isTpHit) {
        signal.status = 'CLOSED_TP';
        signal.closedAt = now;
        signal.closedTimeFa = this.getPersianDateTime();
        signal.exitPrice = currentPrice;
        signal.pnlPercent = pnlPercent;
        signal.leveragedGain = leveragedGain10x;

        this.addTimelineEvent(
          signal,
          'TARGET_REACHED',
          'اصابت تارگت فرانت‌ران و خروج ۱۰۰٪ نقدینگی',
          `تارگت در نرخ ${currentPrice} لمس شد (+${pnlPercent}% حرکت معادل +${leveragedGain10x}% با اهرم ۱۰x). پرونده معامله به طور کامل بسته و سود به تتر تبدیل گردید.`,
          { exitPrice: currentPrice, pnlPercent }
        );

        if (this.telegramService && typeof this.telegramService.sendScalpTpAlert === 'function') {
          await this.telegramService.sendScalpTpAlert(signal);
        }

        historySignals.unshift(signal);
        continue;
      }

      // B) STRICT STRUCTURAL SL HIT -> No Hope, Pure Discipline
      const isSlHit = isLong
        ? currentPrice <= signal.sl
        : currentPrice >= signal.sl;

      if (isSlHit) {
        signal.status = 'CLOSED_SL';
        signal.closedAt = now;
        signal.closedTimeFa = this.getPersianDateTime();
        signal.exitPrice = currentPrice;
        signal.pnlPercent = pnlPercent;
        signal.leveragedGain = leveragedGain10x;

        this.addTimelineEvent(
          signal,
          'STRUCTURAL_STOP_HIT',
          'حد ضرر ساختاری فعال شد (ابطال ۵ دقیقه‌ای)',
          `کف/سقف متراکم ۵ دقیقه در نرخ ${currentPrice} شکسته شد. جهت جلوگیری از آسیب سرمایه و بر اساس نظم اسکالپ، پوزیشن در جا بسته شد (${pnlPercent}%).`,
          { exitPrice: currentPrice, pnlPercent }
        );

        if (this.telegramService && typeof this.telegramService.sendScalpSlAlert === 'function') {
          await this.telegramService.sendScalpSlAlert(signal);
        }

        historySignals.unshift(signal);
        continue;
      }

      // C) LIVE BTC CORRELATION ENGINE (Shield & Whale Power)
      // Suspension Check: Adverse BTC move against our coin
      const isBtcAdverse = isLong ? btc5mState.isDrop : btc5mState.isPump;
      if (isBtcAdverse && !signal.suspensionWarned) {
        signal.status = 'SUSPENDED';
        signal.suspensionWarned = true;

        this.addTimelineEvent(
          signal,
          'BTC_ADVERSE_SUSPENSION',
          'هشدار تعلیق: ترمز بریدن بیت‌کوین در کندل ۵ دقیقه',
          `بیت‌کوین در تایم ۵ دقیقه شتاب مخالف (${btc5mState.changePercent}%) به خود گرفت. به اسکالپرها توصیه می‌شود استاپ را سریعاً به نقطه ورود (Break-Even) منتقل یا در اولین فرصت با حداقل ریسک خارج شوند.`,
          { btcChange: btc5mState.changePercent, currentPrice }
        );

        if (this.telegramService && typeof this.telegramService.sendBtcSuspensionAlert === 'function') {
          await this.telegramService.sendBtcSuspensionAlert(signal, btc5mState);
        }
      }

      // Whale Strength Check: BTC dumps/stalls, but this coin shows strength
      const isBtcWeakOrFlat = isLong ? (btc5mState.changePercent <= -0.12) : (btc5mState.changePercent >= 0.12);
      const isCoinHoldingFirm = pnlPercent >= 0.25;

      if (isBtcWeakOrFlat && isCoinHoldingFirm && !signal.powerConfirmed) {
        signal.powerConfirmed = true;

        this.addTimelineEvent(
          signal,
          'WHALE_POWER_CONFIRMED',
          'تایید قدرت نهنگ و عدم همبستگی منفی',
          `با وجود فشار مخالف در بیت‌کوین (${btc5mState.changePercent}%)، ساختار ۵ دقیقه‌ای ارز کاملاً خریدار دارد (+${pnlPercent}%). احتمال اصابت تارگت فرانت‌ران بسیار بالا ارزیابی می‌شود.`,
          { btcChange: btc5mState.changePercent, currentPnl: pnlPercent }
        );

        if (this.telegramService && typeof this.telegramService.sendWhalePowerAlert === 'function') {
          await this.telegramService.sendWhalePowerAlert(signal, btc5mState);
        }
      }

      // D) MAX SCALP DURATION CHECK (Preventing Stagnant Overholding)
      // Scalp must conclude within 180 minutes (3 hours max).
      if (ageMinutes >= 180) {
        signal.status = 'CLOSED_TIMEOUT';
        signal.closedAt = now;
        signal.closedTimeFa = this.getPersianDateTime();
        signal.exitPrice = currentPrice;
        signal.pnlPercent = pnlPercent;
        signal.leveragedGain = leveragedGain10x;

        this.addTimelineEvent(
          signal,
          'SCALP_TIME_LIMIT',
          'پایان سقف زمانی مجاز اسکالپ (۳ ساعت)',
          `معامله بیش از ۱۸۰ دقیقه راکد ماند. بر اساس متدولوژی اسکالپ، موقعیت در نرخ ${currentPrice} (${pnlPercent > 0 ? '+' : ''}${pnlPercent}%) بسته شد تا مارجین آزاد شود.`,
          { exitPrice: currentPrice, pnlPercent }
        );

        if (this.telegramService && typeof this.telegramService.sendScalpTimeoutAlert === 'function') {
          await this.telegramService.sendScalpTimeoutAlert(signal);
        }

        historySignals.unshift(signal);
        continue;
      }

      // Keep tracking this active position
      signal.lastTrackedPrice = currentPrice;
      signal.lastTrackedPnl = pnlPercent;
      updatedActiveList.push(signal);
    }

    // Persist updated states
    this.saveArraySafely(this.activeSignalsFile, updatedActiveList);
    this.saveArraySafely(this.historySignalsFile, historySignals.slice(0, 150));
    this.activeSignals = updatedActiveList;
    console.log(`[Tracker] Cycle finished. ${updatedActiveList.length} signals remain active.`);
  }
}

export default SignalTracker;
