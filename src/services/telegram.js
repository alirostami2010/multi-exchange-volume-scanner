/**
 * src/services/telegram.js
 * Scalp Sniper Telegram Service
 * - Handles sendNewSignalAlert, sendScanSummary, and sendDailyReport
 * - HTML Entity safe formatting
 * - Deduplication cache to prevent repeated notifications
 */

import fs from 'fs';
import path from 'path';

const CACHE_FILE = path.join(process.cwd(), 'data', 'telegram-sent-cache.json');

function escapeHtml(text) {
  if (typeof text !== 'string') return String(text ?? '');
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export class TelegramService {
  constructor() {
    this.botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    this.chatId = process.env.TELEGRAM_CHAT_ID || '';
    this.sentCache = this.loadCache();
  }

  loadCache() {
    try {
      if (fs.existsSync(CACHE_FILE)) {
        return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      }
    } catch (e) {}
    return {};
  }

  saveCache() {
    try {
      const dir = path.dirname(CACHE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(this.sentCache, null, 2));
    } catch (e) {}
  }

  async sendMessage(text) {
    if (!this.botToken || !this.chatId) {
      console.log('[TELEGRAM] ⚠️ Token or Chat ID missing. Skipping alert.');
      return false;
    }

    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: text,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      });

      const data = await res.json();
      if (!data.ok) {
        console.error(`[TELEGRAM ERROR] ${data.description}`);
        return false;
      }
      return true;
    } catch (err) {
      console.error(`[TELEGRAM EXCEPTION] ${err.message}`);
      return false;
    }
  }

  async sendSignalAlert(signal) {
    if (!signal || !signal.symbol) return false;
    const cacheKey = `SIGNAL_${signal.symbol}_${signal.direction}`;
    
    // Deduplicate within 2 hours
    const now = Date.now();
    if (this.sentCache[cacheKey] && (now - this.sentCache[cacheKey] < 7200000)) {
      console.log(`[TELEGRAM] ⏭️ Signal for ${signal.symbol} recently sent. Skipping duplicate.`);
      return false;
    }

    const dirEmoji = signal.direction === 'LONG' ? '🟢 خرید (LONG)' : '🔴 فروش (SHORT)';
    const cleanStrategy = escapeHtml(signal.strategy || 'ICT Scalp Sniper 15m');
    const cleanReason = escapeHtml(signal.reason || 'شکار نقدینگی و بازپس‌گیری ساختار');
    const rankBadge = (signal.purityScore >= 80) ? '🥇 ستاپ الماس (درجه یک)' : '🥈 ستاپ استاندارد';

    const msg = [
      `🎯 <b>سیگنال اسکلپ نقدینگی صرافی Gate.io</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `💎 <b>کیفیت ستاپ:</b> ${rankBadge} (عیار: ${signal.purityScore || 75}/100)`,
      `🔹 <b>نماد:</b> #${escapeHtml(signal.symbol)}`,
      `📊 <b>جهت معامله:</b> ${dirEmoji}`,
      `⏱️ <b>تایم‌فریم:</b> 15m (تک‌موج بدون دغدغه)`,
      `💰 <b>قیمت ورود:</b> <code>${signal.entryPrice}</code>`,
      `🛑 <b>حد ضرر ساختاری:</b> <code>${signal.stopLoss}</code>`,
      `🎯 <b>تارگت تک‌مرحله‌ای (نقد ۱۰۰٪):</b> <code>${signal.targetPrice || signal.singleTp}</code>`,
      `⚖️ <b>نسبت سود به ریسک (R:R):</b> <code>${signal.rrRatio}</code>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🛡 <b>سیستم خروج امن:</b> انتقال استاپ به نقطه ورود در ۵۵٪ مسیر`,
      `📝 <b>دلیل ورود:</b> ${cleanReason}`,
      `⏱️ <b>زمان صدور:</b> ${new Date().toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran' })} (همین الان)`
    ].join('\n');

    const success = await this.sendMessage(msg);
    if (success) {
      this.sentCache[cacheKey] = now;
      this.saveCache();
    }
    return success;
  }

  async sendNewSignalAlert(signal) {
    return this.sendSignalAlert(signal);
  }

  async sendScanSummary(...args) {
    const payload = args[0] || {};
    const count = Array.isArray(payload) ? payload.length : (payload.count || payload.candidates?.length || payload.setups?.length || 0);
    if (count === 0) return true;

    const msg = [
      `📊 <b>گزارش اسکن دوره‌ای نقدینگی Gate.io</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🎯 ستاپ‌های شناسایی‌شده با عیار بالا: <b>${count}</b>`,
      `💡 تمام موقعیت‌ها با حد ضرر ساختاری و تارگت تک‌مرحله‌ای در ترکر ثبت شدند.`,
      `⏱ زمان اسکن: ${new Date().toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran' })}`
    ].join('\n');

    return await this.sendMessage(msg);
  }

  async sendDailyReport(report = {}) {
    const wins = report.wins ?? report.stats?.wins ?? 0;
    const losses = report.losses ?? report.stats?.losses ?? 0;
    const total = report.totalTrades ?? report.totalSignals ?? (wins + losses);
    const winRate = report.winRate ?? (total > 0 ? ((wins / total) * 100).toFixed(1) : 0);
    const pnl = report.pnl ?? report.totalPnL ?? 0;

    const msg = [
      `📊 <b>گزارش عملکرد روزانه اسکلپر هوشمند (۲۴ ساعته)</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🎯 <b>کل معاملات پردازش‌شده:</b> ${total}`,
      `✅ <b>معاملات موفق (TP):</b> ${wins}`,
      `🛑 <b>معاملات ناموفق (SL):</b> ${losses}`,
      `📈 <b>نرخ برد (Win Rate):</b> ${winRate}%`,
      `💰 <b>تراز بازدهی تخمینی:</b> ${pnl >= 0 ? '+' : ''}${pnl}R`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `💎 <i>سیستم با استراتژی نقدینگی ۱۵ دقیقه و تارگت تک‌مرحله‌ای در حال رصد بازار است.</i>`,
      `⏱️ <b>زمان گزارش:</b> ${new Date().toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran' })}`
    ].join('\n');

    return await this.sendMessage(msg);
  }

  async sendTrackerUpdateAlert(update) {
    if (!update || !update.symbol) return false;
    const msg = [
      `🔔 <b>به‌روزرسانی لحظه‌ای موقعیت</b>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔹 <b>نماد:</b> #${escapeHtml(update.symbol)}`,
      `📢 <b>رویداد:</b> ${escapeHtml(update.title || 'تغییر وضعیت')}`,
      `📝 <b>جزئیات:</b> ${escapeHtml(update.description || '')}`,
      `⏱️ <b>زمان:</b> ${new Date().toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran' })}`
    ].join('\n');

    return await this.sendMessage(msg);
  }
}

export const telegramService = new TelegramService();
export default telegramService;
