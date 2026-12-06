/**
 * src/tracking/signalTracker.js
 *
 * Persistent Signal Lifecycle Tracker
 */

import fs from 'node:fs';
import path from 'node:path';
import { SymbolStats } from './symbolStats.js';

const DATA_DIR = path.join(process.cwd(), 'data');
const SIGNALS_FILE = path.join(DATA_DIR, 'signals.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');

const ACTIVE_STATUSES = new Set([
  'PENDING',
  'ACTIVE',
  'RISK_FREE'
]);

const CLOSED_STATUSES = new Set([
  'CLOSED_TP',
  'CLOSED_SL',
  'CLOSED_BE',
  'CLOSED_MANUAL',
  'CLOSED_INVALID',
  'SUPERSEDED',
  'INVALIDATED',
  'EXPIRED'
]);

export function formatPersianAge(isoDateString) {
  if (!isoDateString) {
    return 'نامشخص';
  }

  const timestamp = new Date(isoDateString).getTime();

  if (!Number.isFinite(timestamp)) {
    return 'نامشخص';
  }

  const elapsedMs = Date.now() - timestamp;

  if (elapsedMs < 0) {
    return 'همین الان';
  }

  const minutes = Math.floor(elapsedMs / 60000);

  if (minutes < 2) {
    return 'همین الان (تازه)';
  }

  if (minutes < 60) {
    return `${minutes} دقیقه پیش`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;

  if (hours < 24) {
    return remainingMinutes === 0
      ? `${hours} ساعت پیش`
      : `${hours} ساعت و ${remainingMinutes} دقیقه پیش`;
  }

  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;

  return remainingHours === 0
    ? `${days} روز پیش`
    : `${days} روز و ${remainingHours} ساعت پیش`;
}

export function formatPersianDateTime(isoDateString) {
  if (!isoDateString) {
    return 'نامشخص';
  }

  const date = new Date(isoDateString);

  if (!Number.isFinite(date.getTime())) {
    return 'نامشخص';
  }

  try {
    return new Intl.DateTimeFormat('fa-IR', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function getLocalDateKey(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);

    const values = Object.fromEntries(
      parts.map(part => [part.type, part.value])
    );

    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function createDeepStatsProxy(target = {}) {
  const handler = {
    get(obj, prop, receiver) {
      if (
        prop === 'then' ||
        prop === 'catch' ||
        typeof prop === 'symbol'
      ) {
        return Reflect.get(obj, prop, receiver);
      }

      if (prop === 'wins') return obj.wins ?? 0;
      if (prop === 'losses') return obj.losses ?? 0;
      if (prop === 'breakeven') return obj.breakeven ?? 0;
      if (prop === 'invalidated') return obj.invalidated ?? 0;
      if (prop === 'superseded') return obj.superseded ?? 0;
      if (prop === 'expired') return obj.expired ?? 0;
      if (prop === 'winRate') return obj.winRate ?? 0;
      if (prop === 'totalPnL') return obj.totalPnL ?? 0;
      if (prop === 'totalR') return obj.totalR ?? 0;
      if (prop === 'activeSignals') return obj.activeSignals ?? 0;
      if (prop === 'totalSignals') return obj.totalSignals ?? 0;

      const existing = Reflect.get(obj, prop, receiver);

      if (existing !== undefined && existing !== null) {
        if (typeof existing === 'object') {
          return createDeepStatsProxy(existing);
        }

        return existing;
      }

      return createDeepStatsProxy(target);
    }
  };

  return new Proxy(target, handler);
}

function toPlainObject(value) {
  if (
    value === null ||
    value === undefined
  ) {
    return value ?? null;
  }

  if (Array.isArray(value)) {
    return value.map(toPlainObject);
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'object') {
    const plain = {};

    for (
      const [key, item] of Object.entries(value)
    ) {
      plain[key] = toPlainObject(item);
    }

    return plain;
  }

  return value;
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, {
      recursive: true
    });
  }

  const tempPath = `${filePath}.tmp`;

  fs.writeFileSync(
    tempPath,
    JSON.stringify(value, null, 2),
    'utf8'
  );

  fs.renameSync(
    tempPath,
    filePath
  );
}

function safeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isLongSignal(signal) {
  return signal?.direction === 'LONG';
}

function isActiveSignal(signal) {
  return ACTIVE_STATUSES.has(signal?.status);
}

function isClosedSignal(signal) {
  return CLOSED_STATUSES.has(signal?.status);
}

function calculateRMultiple(signal, exitPrice) {
  const entry = safeNumber(signal?.entryPrice);
  const stop = safeNumber(
    signal?.initialStopLoss ?? signal?.stopLoss
  );
  const exit = safeNumber(exitPrice);

  if (
    entry === null ||
    stop === null ||
    exit === null
  ) {
    return null;
  }

  const initialRisk = Math.abs(entry - stop);

  if (initialRisk <= 0) {
    return null;
  }

  const direction = isLongSignal(signal) ? 1 : -1;

  return (
    ((exit - entry) * direction) /
    initialRisk
  );
}

function calculateSpotGainPct(
  signal,
  exitPrice
) {
  const entry = safeNumber(signal?.entryPrice);
  const exit = safeNumber(exitPrice);

  if (
    entry === null ||
    exit === null ||
    entry === 0
  ) {
    return null;
  }

  const direction = isLongSignal(signal) ? 1 : -1;

  return (
    ((exit - entry) * direction / entry) *
    100
  );
}

function getSignalSetupKey(candidate) {
  if (!candidate) {
    return 'UNKNOWN::UNKNOWN';
  }

  if (candidate.setupKey) {
    return String(candidate.setupKey);
  }

  const reference =
    candidate.structuralReferenceId ??
    candidate.structuralReference ??
    candidate.id ??
    'UNKNOWN';

  return [
    candidate.symbol ?? 'UNKNOWN',
    candidate.direction ?? 'UNKNOWN',
    candidate.setupType ??
      candidate.strategy ??
      'STRUCTURAL_SETUP',
    reference
  ].join('::');
}

function isEngineMatch(
  signal,
  engineVersion
) {
  if (!engineVersion) {
    return true;
  }

  return (
    signal.engineVersion === engineVersion
  );
}

export class SignalTracker {
  constructor() {
    this.signals = [];
    this.statusMessages = [];
    this.symbolStats = new SymbolStats();

    this._stats = {
      wins: 0,
      losses: 0,
      breakeven: 0,
      invalidated: 0,
      superseded: 0,
      expired: 0,
      winRate: 0,
      totalSignals: 0,
      activeSignals: 0,
      totalClosed: 0,
      totalPnL: 0,
      totalR: 0,
      expectancyR: 0,
      averageWinR: 0,
      averageLossR: 0,
      dailyReports: [],
      dailyReportsSent: {}
    };

    this.initStorage();
  }

  get stats() {
    return createDeepStatsProxy(this._stats);
  }

  set stats(value) {
    this._stats = {
      ...this._stats,
      ...(value ?? {})
    };
  }

  get performance() {
    return createDeepStatsProxy(this._stats);
  }

  get state() {
    return createDeepStatsProxy({
      stats: this._stats,
      signals: this.signals
    });
  }

  get summary() {
    return createDeepStatsProxy(this._stats);
  }

  initStorage() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, {
          recursive: true
        });
      }

      if (fs.existsSync(SIGNALS_FILE)) {
        const parsed = JSON.parse(
          fs.readFileSync(
            SIGNALS_FILE,
            'utf8'
          )
        );

        this.signals = Array.isArray(parsed)
          ? parsed
          : [];

        this.signals = this.signals.map(
          signal => {
            const migrated = { ...signal };

            if (
              migrated.status === 'HIT_TP'
            ) {
              migrated.status = 'CLOSED_TP';
              migrated.result =
                migrated.result ?? 'WIN';
            } else if (
              migrated.status === 'HIT_SL'
            ) {
              migrated.status =
                migrated.isRiskFree
                  ? 'CLOSED_BE'
                  : 'CLOSED_SL';

              migrated.result =
                migrated.result ??
                (
                  migrated.isRiskFree
                    ? 'BREAKEVEN'
                    : 'LOSS'
                );
            } else if (
              migrated.status === 'CLOSED_BE'
            ) {
              migrated.result =
                migrated.result ??
                'BREAKEVEN';
            }

            migrated.events = Array.isArray(
              migrated.events
            )
              ? migrated.events
              : [];

            migrated.setupKey =
              migrated.setupKey ??
              getSignalSetupKey(
                migrated
              );

            migrated.setupType =
              migrated.setupType ??
              migrated.strategy ??
              'STRUCTURAL_SETUP';

            migrated.detectedAt =
              migrated.detectedAt ??
              migrated.createdAt ??
              new Date().toISOString();

            migrated.publishedAt =
              migrated.publishedAt ??
              migrated.createdAt ??
              migrated.detectedAt;

            migrated.enteredAt =
              migrated.enteredAt ??
              migrated.createdAt ??
              migrated.publishedAt;

            migrated.initialStopLoss =
              migrated.initialStopLoss ??
              migrated.stopLoss ??
              null;

            migrated.isRiskFree =
              migrated.isRiskFree === true;

            return migrated;
          }
        );
      }

      if (fs.existsSync(STATS_FILE)) {
        const parsed = JSON.parse(
          fs.readFileSync(
            STATS_FILE,
            'utf8'
          )
        );

        this._stats = {
          ...this._stats,
          ...parsed
        };

        if (
          !Array.isArray(
            this._stats.dailyReports
          )
        ) {
          this._stats.dailyReports = [];
        }

        if (
          !this._stats.dailyReportsSent ||
          typeof this._stats.dailyReportsSent !==
            'object'
        ) {
          this._stats.dailyReportsSent = {};
        }
      }
    } catch (error) {
      console.error(
        `[TRACKER] Failed to load persisted state: ${error.message}`
      );
    }
  }

  saveData() {
    try {
      atomicWriteJson(
        SIGNALS_FILE,
        this.signals
      );

      atomicWriteJson(
        STATS_FILE,
        toPlainObject(this._stats)
      );

      return true;
    } catch (error) {
      console.error(
        `[TRACKER] Failed to save persisted state: ${error.message}`
      );

      return false;
    }
  }

  async fetchCurrentPrice(contract) {
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      7000
    );

    try {
      const response = await fetch(
        `https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${encodeURIComponent(contract)}`,
        {
          headers: {
            Accept: 'application/json'
          },
          signal: controller.signal
        }
      );

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status}`
        );
      }

      const data = await response.json();
      const price = safeNumber(
        data?.[0]?.last
      );

      if (
        price === null ||
        price <= 0
      ) {
        return null;
      }

      return price;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  addSignalEvent(signal, event) {
    if (
      !Array.isArray(signal.events)
    ) {
      signal.events = [];
    }

    const normalizedEvent = {
      timestamp:
        event?.timestamp ??
        new Date().toISOString(),
      type:
        event?.type ??
        'SIGNAL_EVENT',
      title:
        event?.title ??
        'رویداد معاملاتی',
      description:
        event?.description ??
        ''
    };

    signal.events.push(
      normalizedEvent
    );

    return normalizedEvent;
  }

  queueStatusMessage(
    signal,
    message
  ) {
    const payload = {
      ...message,
      symbol: signal.symbol,
      signalId: signal.id,
      direction: signal.direction,
      status: signal.status,
      entryPrice: signal.entryPrice,
      currentPrice:
        message?.currentPrice ??
        null,
      stopLoss: signal.stopLoss,
      targetPrice: signal.targetPrice,
      createdAt: signal.createdAt,
      enteredAt: signal.enteredAt,
      marketContext:
        signal.marketContext ??
        null
    };

    this.statusMessages.push(payload);

    return payload;
  }

  createMarketContext(btcRegime) {
    if (!btcRegime) {
      return null;
    }

    const fuelDirection =
      btcRegime.fuelDirection ??
      btcRegime.fuel ??
      btcRegime.marketMakerFuel ??
      null;

    const activeTrap =
      btcRegime.activeTrap ??
      btcRegime.commander?.activeTrap ??
      null;

    return {
      timestamp:
        new Date().toISOString(),
      regime:
        btcRegime.regime ??
        null,
      trend:
        btcRegime.trend ??
        null,
      price:
        safeNumber(
          btcRegime.price
        ),
      change6h:
        safeNumber(
          btcRegime.change6h
        ),
      safeForLong:
        btcRegime.safeForLong ??
        null,
      safeForShort:
        btcRegime.safeForShort ??
        null,
      fuelDirection,
      activeTrap,
      phase:
        btcRegime.phase ??
        btcRegime.commander?.phase ??
        null
    };
  }

  supersedeActiveSignals(
    engineVersion
  ) {
    if (!engineVersion) {
      return 0;
    }

    let count = 0;

    for (
      const signal of this.signals
    ) {
      if (
        !isActiveSignal(signal) ||
        isEngineMatch(
          signal,
          engineVersion
        )
      ) {
        continue;
      }

      this.closeSignal(signal, {
        status: 'SUPERSEDED',
        result: 'INVALID',
        exitPrice:
          signal.lastPrice ??
          signal.entryPrice,
        title:
          '♻️ موقعیت نسخه قبلی موتور جایگزین شد',
        description:
          `موقعیت فعال موتور ${signal.engineVersion ?? 'LEGACY'} پیش از شروع چرخه ${engineVersion} بسته شد.`
      });

      count++;
    }

    if (count > 0) {
      this.recalculateStats();
      this.saveData();
    }

    return count;
  }

  async updateLiveSignals(
    btcRegime = null,
    engineVersion = null
  ) {
    const updates = [];

    const active = this.signals.filter(
      signal =>
        isActiveSignal(signal) &&
        isEngineMatch(
          signal,
          engineVersion
        )
    );

    for (const signal of active) {
      const currentPrice =
        await this.fetchCurrentPrice(
          signal.symbol
        );

      if (!currentPrice) {
        continue;
      }

      const isLong =
        isLongSignal(signal);

      const ageText =
        formatPersianAge(
          signal.enteredAt ??
          signal.createdAt
        );

      signal.timeSinceIssued =
        formatPersianAge(
          signal.createdAt
        );

      signal.timeInTrade = ageText;

      signal.lastCheckedAt =
        new Date().toISOString();

      signal.lastPrice = currentPrice;

      if (btcRegime) {
        signal.currentMarketContext =
          this.createMarketContext(
            btcRegime
          );
      }

      const targetPrice = safeNumber(
        signal.targetPrice
      );

      const stopPrice = safeNumber(
        signal.stopLoss
      );

      const hitTp =
        targetPrice !== null &&
        (
          isLong
            ? currentPrice >= targetPrice
            : currentPrice <= targetPrice
        );

      const hitSl =
        stopPrice !== null &&
        (
          isLong
            ? currentPrice <= stopPrice
            : currentPrice >= stopPrice
        );

      if (hitTp) {
        this.closeSignal(signal, {
          status: 'CLOSED_TP',
          result: 'WIN',
          exitPrice: currentPrice,
          title:
            '🎯 هدف ساختاری تک‌مرحله‌ای محقق شد',
          description:
            `قیمت ${currentPrice} به هدف ${signal.targetPrice} رسید و موقعیت بسته شد.`
        });

        updates.push(
          this.createTrackerUpdate(
            signal,
            {
              type: 'CLOSED_TP',
              title:
                '🎯 تارگت ساختاری با موفقیت محقق شد',
              description:
                `قیمت خروج: ${currentPrice} | مدت حضور: ${signal.finalAge}`,
              currentPrice
            }
          )
        );

        continue;
      }

      if (hitSl) {
        const isRiskFree =
          signal.isRiskFree === true;

        this.closeSignal(signal, {
          status: isRiskFree
            ? 'CLOSED_BE'
            : 'CLOSED_SL',
          result: isRiskFree
            ? 'BREAKEVEN'
            : 'LOSS',
          exitPrice: currentPrice,
          title: isRiskFree
            ? '🛡 خروج بدون ضرر پس از فعال‌شدن حد ضرر'
            : '🛑 حد ضرر ساختاری فعال شد',
          description:
            `قیمت خروج: ${currentPrice} | مدت حضور: ${signal.finalAge}`
        });

        updates.push(
          this.createTrackerUpdate(
            signal,
            {
              type: signal.status,
              title: isRiskFree
                ? '🛡 معامله بدون ضرر بسته شد'
                : '🛑 معامله در حد ضرر بسته شد',
              description:
                `قیمت خروج: ${currentPrice} | مدت حضور: ${signal.finalAge}`,
              currentPrice
            }
          )
        );

        continue;
      }

      if (
        !signal.isRiskFree &&
        safeNumber(
          signal.breakEvenTrigger
        ) !== null
      ) {
        const triggerReached =
          isLong
            ? currentPrice <=
                Number(signal.targetPrice) &&
              currentPrice >=
                Number(signal.breakEvenTrigger)
            : currentPrice >=
                Number(signal.targetPrice) &&
              currentPrice <=
                Number(signal.breakEvenTrigger);

        if (triggerReached) {
          const previousStop =
            signal.stopLoss;

          signal.isRiskFree = true;
          signal.status = 'RISK_FREE';
          signal.stopLoss = signal.entryPrice;
          signal.stopUpdatedAt =
            new Date().toISOString();

          this.addSignalEvent(signal, {
            type: 'STOP_MOVED',
            title:
              '🛡 حد ضرر به نقطه ورود منتقل شد',
            description:
              `حد ضرر از ${previousStop} به ${signal.entryPrice} منتقل شد.`
          });

          this.queueStatusMessage(
            signal,
            {
              type: 'STOP_MOVED',
              title:
                '🛡 معامله Risk-Free شد',
              description:
                `حد ضرر به نقطه ورود ${signal.entryPrice} منتقل شد.`,
              currentPrice
            }
          );

          updates.push(
            this.createTrackerUpdate(
              signal,
              {
                type: 'RISK_FREE',
                title:
                  '🛡 معامله بدون ریسک شد',
                description:
                  `حد ضرر از ${previousStop} به ${signal.entryPrice} منتقل شد.`,
                currentPrice
              }
            )
          );
        }
      }
    }

    this.recalculateStats();
    this.saveData();

    return updates;
  }

  registerSignals(
    candidates,
    btcRegime = null,
    engineVersion = null
  ) {
    if (
      !Array.isArray(candidates) ||
      candidates.length === 0
    ) {
      return [];
    }

    const registered = [];

    for (const candidate of candidates) {
      if (
        !candidate?.symbol ||
        !candidate?.direction
      ) {
        continue;
      }

      const setupKey =
        getSignalSetupKey(candidate);

      const candidateEngineVersion =
        candidate.engineVersion ??
        engineVersion ??
        'LEGACY';

      const duplicate =
        this.signals.find(signal => {
          if (!isActiveSignal(signal)) {
            return false;
          }

          return (
            signal.symbol === candidate.symbol &&
            signal.direction === candidate.direction &&
            (
              signal.setupKey === setupKey ||
              getSignalSetupKey(signal) ===
                setupKey
            )
          );
        });

      if (duplicate) {
        continue;
      }

      const now = new Date().toISOString();

      for (
        const existing of this.signals
      ) {
        if (
          !isActiveSignal(existing) ||
          existing.symbol !== candidate.symbol ||
          existing.direction !== candidate.direction
        ) {
          continue;
        }

        if (
          existing.setupKey === setupKey ||
          getSignalSetupKey(existing) ===
            setupKey
        ) {
          continue;
        }

        this.closeSignal(existing, {
          status: 'SUPERSEDED',
          result: 'INVALID',
          exitPrice:
            existing.lastPrice ??
            existing.entryPrice,
          title:
            '♻️ موقعیت قبلی با ساختار جدید جایگزین شد',
          description:
            `موقعیت فعال ${existing.symbol} با ساختار جدید ${candidate.symbol} و موتور ${candidateEngineVersion} جایگزین شد.`
        });
      }

      const newSignal = {
        ...candidate,
        id:
          candidate.id ??
          `${candidate.symbol}_${candidate.direction}_${setupKey}_${Date.now()}`,
        setupKey,
        setupType:
          candidate.setupType ??
          candidate.strategy ??
          'STRUCTURAL_SETUP',
        engineVersion:
          candidateEngineVersion,
        detectedAt:
          candidate.detectedAt ??
          now,
        createdAt:
          candidate.createdAt ??
          now,
        publishedAt: now,
        enteredAt:
          candidate.enteredAt ??
          now,
        closedAt: null,
        exitPrice: null,
        timeSinceIssued:
          'همین الان (تازه)',
        timeInTrade:
          'همین الان (تازه)',
        isRiskFree: false,
        status:
          candidate.status ??
          'ACTIVE',
        result: null,
        initialStopLoss:
          candidate.initialStopLoss ??
          candidate.stopLoss ??
          null,
        marketContext:
          this.createMarketContext(
            btcRegime
          ),
        events: Array.isArray(
          candidate.events
        )
          ? [...candidate.events]
          : []
      };

      if (!newSignal.events.length) {
        this.addSignalEvent(
          newSignal,
          {
            type: 'SIGNAL_ISSUED',
            title:
              newSignal.direction === 'LONG'
                ? '🟢 سیگنال خرید ساختاری صادر شد'
                : '🔴 سیگنال فروش ساختاری صادر شد',
            description:
              `ورود: ${newSignal.entryPrice} | حد ضرر: ${newSignal.stopLoss} | هدف: ${newSignal.targetPrice}`
          }
        );
      }

      this.signals.unshift(newSignal);
      registered.push(newSignal);

      this._stats.totalSignals++;
    }

    this.recalculateStats();
    this.saveData();

    return registered;
  }

  closeSignal(signal, closeData) {
    if (
      signal.status === 'SUPERSEDED' ||
      isClosedSignal(signal)
    ) {
      return signal;
    }

    const timestamp =
      new Date().toISOString();

    signal.status = closeData.status;
    signal.result = closeData.result;
    signal.closedAt = timestamp;
    signal.exitPrice = closeData.exitPrice;

    signal.finalAge =
      formatPersianAge(
        signal.enteredAt ??
        signal.createdAt
      );

    signal.spotGainPct =
      calculateSpotGainPct(
        signal,
        closeData.exitPrice
      );

    signal.rMultiple =
      calculateRMultiple(
        signal,
        closeData.exitPrice
      );

    const plannedExit = safeNumber(
      closeData.status === 'CLOSED_TP'
        ? signal.targetPrice
        : signal.stopLoss
    );

    const actualExit = safeNumber(
      closeData.exitPrice
    );

    if (
      plannedExit !== null &&
      actualExit !== null
    ) {
      signal.slippage =
        actualExit - plannedExit;
    }

    this.addSignalEvent(signal, {
      type: closeData.status,
      title: closeData.title,
      description:
        closeData.description
    });

    if (closeData.result === 'WIN') {
      this._stats.wins++;
    } else if (
      closeData.result === 'LOSS'
    ) {
      this._stats.losses++;
    } else if (
      closeData.result === 'BREAKEVEN'
    ) {
      this._stats.breakeven++;
    } else if (
      closeData.result === 'INVALID'
    ) {
      this._stats.invalidated++;
    } else if (
      closeData.result === 'EXPIRED'
    ) {
      this._stats.expired++;
    }

    if (
      closeData.status === 'SUPERSEDED'
    ) {
      this._stats.superseded++;
    }

    if (signal.rMultiple !== null) {
      this._stats.totalR = Number(
        (
          this._stats.totalR +
          signal.rMultiple
        ).toFixed(4)
      );
    }

    if (
      closeData.result === 'WIN' ||
      closeData.result === 'LOSS' ||
      closeData.result === 'BREAKEVEN'
    ) {
      this.symbolStats.recordTrade(
        signal.symbol,
        closeData.result,
        signal.rMultiple ?? 0
      );
    }

    return signal;
  }

  createTrackerUpdate(
    signal,
    update
  ) {
    return {
      ...update,
      symbol: signal.symbol,
      signalId: signal.id,
      direction: signal.direction,
      status: signal.status,
      result: signal.result,
      entryPrice: signal.entryPrice,
      exitPrice: signal.exitPrice,
      stopLoss: signal.stopLoss,
      targetPrice: signal.targetPrice,
      rMultiple: signal.rMultiple,
      spotGainPct: signal.spotGainPct,
      createdAt: signal.createdAt,
      enteredAt: signal.enteredAt,
      closedAt: signal.closedAt,
      finalAge: signal.finalAge,
      marketContext:
        signal.marketContext,
      currentMarketContext:
        signal.currentMarketContext
    };
  }

  recalculateStats() {
    const closed = this.signals.filter(
      isClosedSignal
    );

    const wins = closed.filter(
      signal => signal.result === 'WIN'
    );

    const losses = closed.filter(
      signal => signal.result === 'LOSS'
    );

    const breakeven = closed.filter(
      signal =>
        signal.result === 'BREAKEVEN'
    );

    const totalFinished =
      wins.length +
      losses.length +
      breakeven.length;

    this._stats.wins = wins.length;
    this._stats.losses = losses.length;
    this._stats.breakeven =
      breakeven.length;

    this._stats.totalClosed =
      closed.length;

    this._stats.activeSignals =
      this.signals.filter(
        isActiveSignal
      ).length;

    this._stats.winRate =
      totalFinished > 0
        ? Number(
            (
              (wins.length / totalFinished) *
              100
            ).toFixed(1)
          )
        : 0;

    const totalR = closed.reduce(
      (sum, signal) =>
        sum + (signal.rMultiple ?? 0),
      0
    );

    this._stats.totalR = Number(
      totalR.toFixed(4)
    );

    this._stats.totalPnL =
      this._stats.totalR;

    this._stats.expectancyR =
      totalFinished > 0
        ? Number(
            (
              totalR / totalFinished
            ).toFixed(4)
          )
        : 0;

    this._stats.averageWinR =
      wins.length > 0
        ? Number(
            (
              wins.reduce(
                (sum, signal) =>
                  sum +
                  (signal.rMultiple ?? 0),
                0
              ) / wins.length
            ).toFixed(4)
          )
        : 0;

    this._stats.averageLossR =
      losses.length > 0
        ? Number(
            (
              losses.reduce(
                (sum, signal) =>
                  sum +
                  (signal.rMultiple ?? 0),
                0
              ) / losses.length
            ).toFixed(4)
          )
        : 0;
  }

  consumeStatusMessages() {
    const messages = [
      ...this.statusMessages
    ];

    this.statusMessages = [];

    return messages;
  }

  async maybeGenerateDailyReport(
    engineVersion = null
  ) {
    const todayKey = getLocalDateKey();

    const existingIndex =
      this._stats.dailyReports.findIndex(
        report => report.date === todayKey
      );

    const issued = this.signals.filter(
      signal => {
        if (!signal.createdAt) {
          return false;
        }

        return (
          isEngineMatch(
            signal,
            engineVersion
          ) &&
          getLocalDateKey(
            new Date(signal.createdAt)
          ) === todayKey
        );
      }
    );

    const entered = this.signals.filter(
      signal => {
        if (!signal.enteredAt) {
          return false;
        }

        return (
          isEngineMatch(
            signal,
            engineVersion
          ) &&
          getLocalDateKey(
            new Date(signal.enteredAt)
          ) === todayKey
        );
      }
    );

    const closed = this.signals.filter(
      signal => {
        if (!signal.closedAt) {
          return false;
        }

        return (
          isEngineMatch(
            signal,
            engineVersion
          ) &&
          getLocalDateKey(
            new Date(signal.closedAt)
          ) === todayKey
        );
      }
    );

    const wins = closed.filter(
      signal => signal.result === 'WIN'
    );

    const losses = closed.filter(
      signal => signal.result === 'LOSS'
    );

    const breakeven = closed.filter(
      signal =>
        signal.result === 'BREAKEVEN'
    );

    const invalid = closed.filter(
      signal =>
        signal.result === 'INVALID'
    );

    const totalFinished =
      wins.length +
      losses.length +
      breakeven.length;

    const totalR = closed.reduce(
      (sum, signal) =>
        sum + (signal.rMultiple ?? 0),
      0
    );

    const report = {
      date: todayKey,
      generatedAt:
        new Date().toISOString(),
      engineVersion:
        engineVersion ??
        'ALL',
      issued: issued.length,
      entered: entered.length,
      closed: closed.length,
      active:
        this.signals.filter(
          signal =>
            isEngineMatch(
              signal,
              engineVersion
            ) &&
            isActiveSignal(signal)
        ).length,
      wins: wins.length,
      losses: losses.length,
      breakeven:
        breakeven.length,
      invalid:
        invalid.length,
      winRate:
        totalFinished > 0
          ? Number(
              (
                (wins.length / totalFinished) *
                100
              ).toFixed(1)
            )
          : 0,
      totalR: Number(
        totalR.toFixed(4)
      ),
      netPnlR: Number(
        totalR.toFixed(4)
      ),
      grossProfitR: Number(
        wins
          .reduce(
            (sum, signal) =>
              sum +
              Math.max(
                0,
                signal.rMultiple ?? 0
              ),
            0
          )
          .toFixed(4)
      ),
      grossLossR: Number(
        Math.abs(
          losses
            .reduce(
              (sum, signal) =>
                sum +
                Math.min(
                  0,
                  signal.rMultiple ?? 0
                ),
              0
            )
        ).toFixed(4)
      ),
      expectancyR:
        totalFinished > 0
          ? Number(
              (
                totalR / totalFinished
              ).toFixed(4)
            )
          : 0,
      bestTrade:
        closed.length > 0
          ? closed.reduce(
              (best, signal) => {
                if (!best) {
                  return signal;
                }

                return (
                  (signal.rMultiple ?? 0) >
                  (best.rMultiple ?? 0)
                )
                  ? signal
                  : best;
              },
              null
            )?.id ?? null
          : null,
      worstTrade:
        closed.length > 0
          ? closed.reduce(
              (worst, signal) => {
                if (!worst) {
                  return signal;
                }

                return (
                  (signal.rMultiple ?? 0) <
                  (worst.rMultiple ?? 0)
                )
                  ? signal
                  : worst;
              },
              null
            )?.id ?? null
          : null
    };

    if (existingIndex === -1) {
      this._stats.dailyReports.push(
        report
      );
    } else {
      this._stats.dailyReports[
        existingIndex
      ] = report;
    }

    this._stats.dailyReports.sort(
      (first, second) =>
        first.date.localeCompare(
          second.date
        )
    );

    this.saveData();

    return report;
  }

  shouldSendDailyReport(report) {
    if (!report) {
      return false;
    }

    const key =
      `${report.date}_${report.engineVersion}`;

    if (
      this._stats.dailyReportsSent[key]
    ) {
      return false;
    }

    this._stats.dailyReportsSent[key] =
      new Date().toISOString();

    this.saveData();

    return true;
  }

  getWebExport(
    engineVersion = null
  ) {
    const enriched = this.signals.map(
      signal => ({
        ...signal,
        timeSinceIssued:
          formatPersianAge(
            signal.createdAt
          ),
        timeInTrade:
          formatPersianAge(
            signal.enteredAt ??
            signal.createdAt
          ),
        createdAtPersian:
          formatPersianDateTime(
            signal.createdAt
          ),
        enteredAtPersian:
          formatPersianDateTime(
            signal.enteredAt
          ),
        closedAtPersian:
          formatPersianDateTime(
            signal.closedAt
          ),
        lastCheckedAtPersian:
          formatPersianDateTime(
            signal.lastCheckedAt
          )
      })
    );

    const activeSignals =
      enriched.filter(
        signal =>
          isActiveSignal(signal) &&
          isEngineMatch(
            signal,
            engineVersion
          )
      );

    const history =
      enriched.filter(
        isClosedSignal
      );

    const totals = {
      active: activeSignals.length,
      closed: history.length,
      wins:
        history.filter(
          signal => signal.result === 'WIN'
        ).length,
      losses:
        history.filter(
          signal => signal.result === 'LOSS'
        ).length,
      neutral:
        history.filter(
          signal =>
            signal.result === 'BREAKEVEN'
        ).length,
      invalid:
        history.filter(
          signal =>
            signal.result === 'INVALID'
        ).length,
      totalPnL: this._stats.totalPnL,
      totalR: this._stats.totalR,
      winRate: this._stats.winRate,
      expectancyR:
        this._stats.expectancyR
    };

    const plainStats =
      toPlainObject(this._stats);

    return {
      signals: enriched,
      activeSignals,
      history,
      totals,
      stats: plainStats,
      performance: plainStats,
      state: plainStats,
      summary: plainStats,
      dailyReports:
        toPlainObject(
          this._stats.dailyReports
        ),
      updatedAt:
        new Date().toISOString(),
      updatedAtPersian:
        formatPersianDateTime(
          new Date()
        )
    };
  }

  saveState() {
    this.saveData();

    return {
      stats:
        createDeepStatsProxy(
          this._stats
        ),
      performance:
        createDeepStatsProxy(
          this._stats
        ),
      state:
        createDeepStatsProxy(
          this._stats
        ),
      summary:
        createDeepStatsProxy(
          this._stats
        ),
      signals: this.signals,
      wins: this._stats.wins,
      losses: this._stats.losses,
      breakeven:
        this._stats.breakeven,
      invalidated:
        this._stats.invalidated,
      superseded:
        this._stats.superseded,
      winRate: this._stats.winRate,
      totalR: this._stats.totalR
    };
  }
}

export const signalTracker =
  new SignalTracker();

export default signalTracker;
