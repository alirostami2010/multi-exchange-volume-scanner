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

export class SymbolStats {
  constructor() {
    this.stats = new Map();
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(STATS_FILE)) return;

      const raw = fs.readFileSync(STATS_FILE, 'utf8');
      const data = JSON.parse(raw);

      for (const [key, value] of Object.entries(data)) {
        this.stats.set(key, value);
      }
    } catch (error) {
      console.error(
        `[SYMBOL STATS] Failed to load stats: ${error.message}`
      );
    }
  }

  save() {
    try {
      const obj = Object.fromEntries(this.stats);
      atomicWriteJson(STATS_FILE, obj);
    } catch (error) {
      console.error(
        `[SYMBOL STATS] Failed to save stats: ${error.message}`
      );
    }
  }

  recordTrade(symbol, result = 'BREAKEVEN', rMultiple = 0) {
    const current = this.stats.get(symbol) || {
      trades: 0,
      wins: 0,
      losses: 0,
      breakeven: 0,
      totalR: 0,
      averageWinR: 0,
      averageLossR: 0,
      expectancyR: 0,
      winRate: 0,
      lastTradeAt: null
    };

    current.trades++;

    if (result === 'WIN') {
      current.wins++;
    } else if (result === 'LOSS') {
      current.losses++;
    } else if (result === 'BREAKEVEN') {
      current.breakeven++;
    }

    const safeR = Number.isFinite(Number(rMultiple))
      ? Number(rMultiple)
      : 0;

    current.totalR = Number((current.totalR + safeR).toFixed(4));

    const finished =
      current.wins + current.losses + current.breakeven;

    current.winRate =
      finished > 0
        ? Number(
            ((current.wins / finished) * 100).toFixed(1)
          )
        : 0;

    current.averageWinR = current.wins
      ? Number(
          (
            current.winsRTotal ?? 0
          ) / current.wins
        ).toFixed(4)
      : 0;

    current.averageLossR = current.losses
      ? Number(
          (
            current.lossesRTotal ?? 0
          ) / current.losses
        ).toFixed(4)
      : 0;

    current.expectancyR =
      finished > 0
        ? Number((current.totalR / finished).toFixed(4))
        : 0;

    current.lastTradeAt = new Date().toISOString();

    this.stats.set(symbol, current);
    this.save();
  }

  getSymbolWinRate(symbol) {
    const stats = this.stats.get(symbol);
    return stats?.trades > 0 ? stats.winRate : null;
  }

  getSymbolStats(symbol) {
    return this.stats.get(symbol) ?? null;
  }
}
