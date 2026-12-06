/**
 * src/tracking/symbolStats.js
 *
 * Keeps lightweight historical performance data for every symbol.
 * This file does not store candles or other heavy market data.
 */

import fs from 'node:fs';
import path from 'node:path';

const STATS_FILE = path.resolve('data/symbol-stats.json');

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function atomicWriteJson(filePath, value) {
  ensureDir(filePath);

  const tempPath = `${filePath}.tmp`;

  fs.writeFileSync(
    tempPath,
    JSON.stringify(value, null, 2),
    'utf8'
  );

  fs.renameSync(tempPath, filePath);
}

function safeNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export class SymbolStats {
  constructor() {
    this.stats = new Map();
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(STATS_FILE)) {
        return;
      }

      const raw = fs.readFileSync(STATS_FILE, 'utf8');
      const data = JSON.parse(raw);

      if (!data || typeof data !== 'object') {
        return;
      }

      for (const [key, value] of Object.entries(data)) {
        this.stats.set(key, {
          trades: safeNumber(value?.trades),
          wins: safeNumber(value?.wins),
          losses: safeNumber(value?.losses),
          breakeven: safeNumber(value?.breakeven),
          totalR: safeNumber(value?.totalR),
          winsRTotal: safeNumber(value?.winsRTotal),
          lossesRTotal: safeNumber(value?.lossesRTotal),
          averageWinR: safeNumber(value?.averageWinR),
          averageLossR: safeNumber(value?.averageLossR),
          expectancyR: safeNumber(value?.expectancyR),
          winRate: safeNumber(value?.winRate),
          lastTradeAt: value?.lastTradeAt ?? null
        });
      }
    } catch (error) {
      console.error(
        `[SYMBOL STATS] Failed to load stats: ${error.message}`
      );
    }
  }

  save() {
    try {
      const object = Object.fromEntries(this.stats);
      atomicWriteJson(STATS_FILE, object);
      return true;
    } catch (error) {
      console.error(
        `[SYMBOL STATS] Failed to save stats: ${error.message}`
      );
      return false;
    }
  }

  recordTrade(symbol, result = 'BREAKEVEN', rMultiple = 0) {
    if (!symbol) {
      return null;
    }

    const current = this.stats.get(symbol) || {
      trades: 0,
      wins: 0,
      losses: 0,
      breakeven: 0,
      totalR: 0,
      winsRTotal: 0,
      lossesRTotal: 0,
      averageWinR: 0,
      averageLossR: 0,
      expectancyR: 0,
      winRate: 0,
      lastTradeAt: null
    };

    const normalizedResult = String(
      result || 'BREAKEVEN'
    ).toUpperCase();

    const safeR = safeNumber(rMultiple);

    current.trades++;

    if (normalizedResult === 'WIN') {
      current.wins++;
      current.winsRTotal = Number(
        (current.winsRTotal + safeR).toFixed(4)
      );
    } else if (normalizedResult === 'LOSS') {
      current.losses++;
      current.lossesRTotal = Number(
        (current.lossesRTotal + safeR).toFixed(4)
      );
    } else if (normalizedResult === 'BREAKEVEN') {
      current.breakeven++;
    }

    current.totalR = Number(
      (current.totalR + safeR).toFixed(4)
    );

    const finished =
      current.wins +
      current.losses +
      current.breakeven;

    current.winRate =
      finished > 0
        ? Number(
            ((current.wins / finished) * 100).toFixed(1)
          )
        : 0;

    current.averageWinR =
      current.wins > 0
        ? Number(
            (current.winsRTotal / current.wins).toFixed(4)
          )
        : 0;

    current.averageLossR =
      current.losses > 0
        ? Number(
            (current.lossesRTotal / current.losses).toFixed(4)
          )
        : 0;

    current.expectancyR =
      finished > 0
        ? Number(
            (current.totalR / finished).toFixed(4)
          )
        : 0;

    current.lastTradeAt = new Date().toISOString();

    this.stats.set(symbol, current);
    this.save();

    return current;
  }

  getSymbolWinRate(symbol) {
    const stats = this.stats.get(symbol);

    if (!stats || stats.trades === 0) {
      return null;
    }

    return stats.winRate;
  }

  getSymbolStats(symbol) {
    return this.stats.get(symbol) || null;
  }

  getAllStats() {
    return Object.fromEntries(this.stats);
  }
}

export const symbolStats = new SymbolStats();
export default symbolStats;
