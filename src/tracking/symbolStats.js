import fs from 'node:fs';
import path from 'node:path';

const STATS_FILE = path.resolve('data/symbol-stats.json');

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

export class SymbolStats {
  constructor() {
    this.stats = new Map();
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(STATS_FILE)) {
        const raw = fs.readFileSync(STATS_FILE, 'utf8');
        const data = JSON.parse(raw);
        for (const [key, value] of Object.entries(data)) {
          this.stats.set(key, value);
        }
      }
    } catch (e) {
      this.stats = new Map();
    }
  }

  save() {
    try {
      ensureDir(STATS_FILE);
      const obj = Object.fromEntries(this.stats);
      fs.writeFileSync(STATS_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
      // نادیده گرفتن خطای ذخیره موقت
    }
  }

  recordTrade(symbol, isWin, rMultiple = 0) {
    const current = this.stats.get(symbol) || {
      trades: 0,
      wins: 0,
      losses: 0,
      totalR: 0,
      winRate: 0,
      lastTradeAt: 0
    };

    current.trades++;
    if (isWin) current.wins++;
    else current.losses++;
    current.totalR += rMultiple;
    current.winRate = Number(((current.wins / current.trades) * 100).toFixed(1));
    current.lastTradeAt = Date.now();

    this.stats.set(symbol, current);
    this.save();
  }

  getSymbolWinRate(symbol) {
    const s = this.stats.get(symbol);
    return s ? s.winRate : 50; // مقدار پیش‌فرض در صورت نبود سابقه
  }
}
