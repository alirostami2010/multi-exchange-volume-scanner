/**
 * src/tracking/signalTracker.js
 * --------------------------------------------------------------------------------
 * 15m/5m Scalp Sniper Tracker (ESM + Native Fetch)
 * Fully compatible with src/index.js pipeline
 * --------------------------------------------------------------------------------
 */

import fs from 'fs';
import path from 'path';

export class SignalTracker {
  constructor(telegramService = null) {
    this.telegramService = telegramService;
    this.dataDir = path.join(process.cwd(), 'data');
    this.activeSignalsFile = path.join(this.dataDir, 'active-signals.json');
    this.historySignalsFile = path.join(this.dataDir, 'signal-history.json');

    this.gateFuturesBase = 'https://api.gateio.ws/api/v4/futures/usdt';
    this.ensureDirectoryExists(this.dataDir);

    this.activeSignals = this.loadArraySafely(this.activeSignalsFile);
    this.historySignals = this.loadArraySafely(this.historySignalsFile);
    this.statusMessagesQueue = [];
    this.pendingAlerts = [];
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
    if (!fs.existsSync(filePath)) return [];
    try {
      const raw = fs.readFileSync(filePath, 'utf-8').trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.signals)) return parsed.signals;
      if (parsed && typeof parsed === 'object') return Object.values(parsed);
      return [];
    } catch (err) {
      console.warn(`[Tracker] Warning loading ${filePath}: ${err.message}`);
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
      console.error(`[Tracker] Write error ${filePath}:`, err.message);
      return false;
    }
  }

  addTimelineEvent(signal, eventType, title, description, extra = {}) {
    if (!signal.timeline) signal.timeline = [];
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
    console.log(`[Timeline][${signal.symbol}] ${title}`);
    return event;
  }

  async fetchJson(url, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }

  async fetchAllTickers() {
    try {
      const data = await this.fetchJson(`${this.gateFuturesBase}/tickers`, 8000);
      const tickerMap = new Map();
      if (Array.isArray(data)) {
        for (const item of data) {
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
      console.error('[Tracker] Error fetching tickers:', err.message);
      return new Map();
    }
  }

  async fetchBtc5mState() {
    try {
      const data = await this.fetchJson(
        `${this.gateFuturesBase}/candlesticks?contract=BTC_USDT&interval=5m&limit=3`,
        6000
      );
      if (!Array.isArray(data) || data.length < 2) {
        return { isDrop: false, isPump: false, changePercent: 0 };
      }
      const latest = data[data.length - 1];
      const open = parseFloat(latest.o || latest[5] || '0');
      const close = parseFloat(latest.c || latest[2] || '0');
      if (open <= 0) return { isDrop: false, isPump: false, changePercent: 0 };

      const changePercent = ((close - open) / open) * 100;
      return {
        isDrop: changePercent <= -0.32,
        isPump: changePercent >= 0.32,
        changePercent: parseFloat(changePercent.toFixed(2)),
        open,
        close
      };
    } catch (err) {
      console.warn('[Tracker] BTC 5m fetch failed:', err.message);
      return { isDrop: false, isPump: false, changePercent: 0 };
    }
  }

  // =========================================================================
  // Methods required by src/index.js
  // =========================================================================

  /**
   * Called by index.js in Step 2:
   * const liveUpdates = await tracker.updateLiveSignals();
   * for (const update of liveUpdates) { ... }
   */
  async updateLiveSignals() {
    this.pendingAlerts = [];
    await this.trackActiveSignals();
    return this.pendingAlerts;
  }

  /**
   * Called by index.js in Step 3:
   * const statusMessages = tracker.consumeStatusMessages();
   */
  consumeStatusMessages() {
    const messages = [...this.statusMessagesQueue];
    this.statusMessagesQueue = [];
    return messages;
  }

  addStatusMessage(msg) {
    if (msg) this.statusMessagesQueue.push(msg);
  }

  async trackActiveSignals() {
    const activeSignals = this.loadArraySafely(this.activeSignalsFile);
    if (activeSignals.length === 0) {
      console.log('[Tracker] No active scalp signals in tracking queue.');
      this.activeSignals = [];
      return [];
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
        updatedActiveList.push(signal);
        continue;
      }

      const currentPrice = ticker.last;
      const isLong = signal.type === 'LONG';
      const ageMinutes = Math.round((now - (signal.createdAt || now)) / 60000);

      // STATE 1: PENDING_ENTRY
      if (signal.status === 'PENDING_ENTRY') {
        const enteredZone = isLong
          ? (currentPrice <= signal.entryMax && currentPrice >= signal.sl)
          : (currentPrice >= signal.entryMin && currentPrice <= signal.sl);

        const hitTpPrematurely = isLong
          ? currentPrice >= signal.singleTp
          : currentPrice <= signal.singleTp;

        if (hitTpPrematurely) {
          signal.status = 'MISSED_ENTRY';
          signal.closedAt = now;
          signal.closedTimeFa = this.getPersianDateTime();
          const evt = this.addTimelineEvent(signal, 'MISSED_ENTRY',
            'فرار قیمت به تارگت بدون ورود',
            `قیمت بدون پولبک به ${signal.entryMin}-${signal.entryMax} مستقیماً به تارگت رسید.`,
            { triggerPrice: currentPrice });

          this.pendingAlerts.push({
            symbol: signal.symbol,
            type: 'MISSED_ENTRY',
            signal,
            event: evt
          });

          historySignals.unshift(signal);
          continue;
        }

        if (enteredZone) {
          signal.status = 'ACTIVE';
          signal.isFilled = true;
          signal.fillPrice = currentPrice;
          signal.filledAt = now;
          signal.filledTimeFa = this.getPersianDateTime();
          const evt = this.addTimelineEvent(signal, 'ENTRY_FILLED',
            'فعال‌سازی شکارچی در باکس ورود',
            `اوردر در نرخ ${currentPrice} فعال شد.`,
            { fillPrice: currentPrice });

          this.pendingAlerts.push({
            symbol: signal.symbol,
            type: 'ENTRY_FILLED',
            signal,
            event: evt
          });

          updatedActiveList.push(signal);
          continue;
        }

        const invalidBeforeEntry = isLong ? currentPrice <= signal.sl : currentPrice >= signal.sl;
        if (invalidBeforeEntry) {
          signal.status = 'CANCELLED_PRE_ENTRY';
          signal.closedAt = now;
          signal.closedTimeFa = this.getPersianDateTime();
          this.addTimelineEvent(signal, 'PRE_ENTRY_INVALIDATED',
            'شکست زودهنگام کف/سقف ساختاری',
            `قیمت ${currentPrice} حد ابطال ${signal.sl} را شکست.`,
            { triggerPrice: currentPrice });
          historySignals.unshift(signal);
          continue;
        }

        if (ageMinutes > 120) {
          signal.status = 'EXPIRED_ENTRY_TIMEOUT';
          signal.closedAt = now;
          signal.closedTimeFa = this.getPersianDateTime();
          this.addTimelineEvent(signal, 'ENTRY_TIMEOUT', 'انقضای زمان ورود', 'پس از ۲ ساعت منقضی شد.');
          historySignals.unshift(signal);
          continue;
        }

        updatedActiveList.push(signal);
        continue;
      }

      // STATE 2: ACTIVE or SUSPENDED
      const fillPrice = signal.fillPrice || (isLong ? signal.entryMax : signal.entryMin);
      const rawPriceChange = isLong
        ? ((currentPrice - fillPrice) / fillPrice) * 100
        : ((fillPrice - currentPrice) / fillPrice) * 100;

      const pnlPercent = parseFloat(rawPriceChange.toFixed(2));
      const leveragedGain10x = parseFloat((pnlPercent * 10).toFixed(1));

      // A) TP HIT
      const isTpHit = isLong ? currentPrice >= signal.singleTp : currentPrice <= signal.singleTp;
      if (isTpHit) {
        signal.status = 'CLOSED_TP';
        signal.closedAt = now;
        signal.closedTimeFa = this.getPersianDateTime();
        signal.exitPrice = currentPrice;
        signal.pnlPercent = pnlPercent;
        signal.leveragedGain = leveragedGain10x;

        const evt = this.addTimelineEvent(signal, 'TARGET_REACHED',
          'اصابت تارگت و خروج ۱۰۰٪ نقدینگی',
          `تارگت ${currentPrice} لمس شد (+${pnlPercent}% اسپات، +${leveragedGain10x}% با 10x).`,
          { exitPrice: currentPrice, pnlPercent });

        this.pendingAlerts.push({
          symbol: signal.symbol,
          type: 'CLOSED_TP',
          signal,
          event: evt
        });

        historySignals.unshift(signal);
        continue;
      }

      // B) SL HIT
      const isSlHit = isLong ? currentPrice <= signal.sl : currentPrice >= signal.sl;
      if (isSlHit) {
        signal.status = 'CLOSED_SL';
        signal.closedAt = now;
        signal.closedTimeFa = this.getPersianDateTime();
        signal.exitPrice = currentPrice;
        signal.pnlPercent = pnlPercent;
        signal.leveragedGain = leveragedGain10x;

        const evt = this.addTimelineEvent(signal, 'STRUCTURAL_STOP_HIT',
          'حد ضرر ساختاری فعال شد',
          `ساختار ۵ دقیقه در ${currentPrice} شکسته شد (${pnlPercent}%).`,
          { exitPrice: currentPrice, pnlPercent });

        this.pendingAlerts.push({
          symbol: signal.symbol,
          type: 'CLOSED_SL',
          signal,
          event: evt
        });

        historySignals.unshift(signal);
        continue;
      }

      // C) BTC SUSPENSION
      const isBtcAdverse = isLong ? btc5mState.isDrop : btc5mState.isPump;
      if (isBtcAdverse && !signal.suspensionWarned) {
        signal.status = 'SUSPENDED';
        signal.suspensionWarned = true;
        const evt = this.addTimelineEvent(signal, 'BTC_ADVERSE_SUSPENSION',
          'هشدار تعلیق: حرکت مخالف بیت‌کوین',
          `بیت‌کوین ${btc5mState.changePercent}% مخالف. استاپ را به Break-Even منتقل کنید.`,
          { btcChange: btc5mState.changePercent, currentPrice });

        this.pendingAlerts.push({
          symbol: signal.symbol,
          type: 'BTC_ADVERSE_SUSPENSION',
          signal,
          btcState: btc5mState,
          event: evt
        });
      }

      // D) WHALE POWER
      const isBtcWeakOrFlat = isLong ? (btc5mState.changePercent <= -0.12) : (btc5mState.changePercent >= 0.12);
      const isCoinHoldingFirm = pnlPercent >= 0.25;
      if (isBtcWeakOrFlat && isCoinHoldingFirm && !signal.powerConfirmed) {
        signal.powerConfirmed = true;
        const evt = this.addTimelineEvent(signal, 'WHALE_POWER_CONFIRMED',
          'تایید قدرت نهنگ',
          `با وجود فشار BTC (${btc5mState.changePercent}%)، نماد +${pnlPercent}% سود دارد.`,
          { btcChange: btc5mState.changePercent, currentPnl: pnlPercent });

        this.pendingAlerts.push({
          symbol: signal.symbol,
          type: 'WHALE_POWER_CONFIRMED',
          signal,
          btcState: btc5mState,
          event: evt
        });
      }

      // E) TIMEOUT (180 min)
      if (ageMinutes >= 180) {
        signal.status = 'CLOSED_TIMEOUT';
        signal.closedAt = now;
        signal.closedTimeFa = this.getPersianDateTime();
        signal.exitPrice = currentPrice;
        signal.pnlPercent = pnlPercent;
        signal.leveragedGain = leveragedGain10x;

        const evt = this.addTimelineEvent(signal, 'SCALP_TIME_LIMIT',
          'پایان سقف زمانی اسکالپ (۳ ساعت)',
          `موقعیت در ${currentPrice} بسته شد.`,
          { exitPrice: currentPrice, pnlPercent });

        this.pendingAlerts.push({
          symbol: signal.symbol,
          type: 'CLOSED_TIMEOUT',
          signal,
          event: evt
        });

        historySignals.unshift(signal);
        continue;
      }

      signal.lastTrackedPrice = currentPrice;
      signal.lastTrackedPnl = pnlPercent;
      updatedActiveList.push(signal);
    }

    this.activeSignals = updatedActiveList;
    this.historySignals = historySignals;
    this.saveArraySafely(this.activeSignalsFile, updatedActiveList);
    this.saveArraySafely(this.historySignalsFile, historySignals.slice(0, 150));
    console.log(`[Tracker] Cycle finished. ${updatedActiveList.length} signals remain active.`);

    return updatedActiveList;
  }

  async addNewSignal(newSignal) {
    const activeSignals = this.loadArraySafely(this.activeSignalsFile);
    const exists = activeSignals.some(
      s => s.symbol === newSignal.symbol && ['PENDING_ENTRY', 'ACTIVE', 'SUSPENDED'].includes(s.status)
    );
    if (exists) {
      console.log(`[Tracker] Duplicate signal for ${newSignal.symbol}. Skipping.`);
      return false;
    }
    activeSignals.push(newSignal);
    this.saveArraySafely(this.activeSignalsFile, activeSignals);
    this.activeSignals = activeSignals;
    console.log(`[Tracker] New signal added: ${newSignal.symbol} (${newSignal.type})`);
    return true;
  }

  async addSignal(signalData) {
    return this.addNewSignal(signalData);
  }

  async registerSignal(signalData) {
    return this.addNewSignal(signalData);
  }

  getActiveSignals() {
    return this.activeSignals;
  }

  getHistory() {
    return this.historySignals;
  }

  getSummary() {
    const history = this.historySignals;
    const tpCount = history.filter(s => s.status === 'CLOSED_TP').length;
    const slCount = history.filter(s => s.status === 'CLOSED_SL').length;
    const decided = tpCount + slCount;
    return {
      activeCount: this.activeSignals.length,
      totalHistory: history.length,
      tpCount,
      slCount,
      winRate: decided > 0 ? Math.round((tpCount / decided) * 100) : 0
    };
  }
}

export default SignalTracker;
