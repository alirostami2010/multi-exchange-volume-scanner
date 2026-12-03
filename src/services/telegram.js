import { sleep } from './gate.js';

const MAX_LENGTH = 3800;
const TIMEOUT_MS = 35000; // افزایش به ۳۵ ثانیه برای سرورهای خارج

function getCreds() {
  let token = process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN;
  return { token, chatId: process.env.TELEGRAM_CHAT_ID };
}

export function telegramConfigured() {
  const c = getCreds();
  return Boolean(c.token && c.chatId);
}

function splitMsg(text) {
  const chunks = [];
  let cur = '';
  for (const line of String(text).split('\n')) {
    const pcs = [];
    let pc = '';
    for (const ch of line) {
      if (pc.length + ch.length > MAX_LENGTH) {
        pcs.push(pc);
        pc = '';
      }
      pc += ch;
    }
    pcs.push(pc);
    for (const p of pcs) {
      const c = cur ? cur + '\n' + p : p;
      if (c.length > MAX_LENGTH) {
        if (cur) chunks.push(cur);
        cur = p;
      } else {
        cur = c;
      }
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

export async function sendTelegram(text, replyToMessageId = null) {
  const { token, chatId } = getCreds();
  if (!token || !chatId) return { sent: false, reason: 'MISSING_CREDENTIALS' };

  const chunks = splitMsg(text);
  if (!chunks.length) return { sent: false, reason: 'EMPTY_MESSAGE' };

  const isLoud =
    String(text).includes('👑') ||
    String(text).includes('⭐ ۴/۵') ||
    String(text).includes('🛑 خروج اضطراری') ||
    String(text).includes('🎯 ورود فعال شد');

  const ids = [];
  let confAt = null;

  for (let i = 0; i < chunks.length; i++) {
    const payload = {
      chat_id: chatId,
      text: chunks[i],
      disable_web_page_preview: true,
      disable_notification: !isLoud,
    };

    if (i === 0 && Number.isFinite(replyToMessageId)) {
      payload.reply_to_message_id = replyToMessageId;
      payload.allow_sending_without_reply = true;
    }

    let success = false;
    let lastError = null;

    // سیستم تلاش مجدد تا ۳ مرتبه در صورت کندی شبکه
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        const data = await res.json().catch(() => null);

        if (res.ok && data?.ok) {
          ids.push(Number.isFinite(data.result?.message_id) ? data.result.message_id : null);
          confAt = new Date().toISOString();
          success = true;
          break;
        } else {
          lastError = new Error(data?.description || `HTTP ${res.status}`);
        }
      } catch (err) {
        lastError = err;
      }

      if (attempt < 3) await sleep(1500 * attempt);
    }

    if (!success) {
      throw new Error(`Telegram error part ${i + 1}: ${lastError?.message || 'Network Timeout'}`);
    }

    if (i < chunks.length - 1) await sleep(300);
  }

  return { sent: true, parts: chunks.length, messageIds: ids, confirmedAt: confAt };
}

const fp = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Number(n.toPrecision(8)).toString() : '—';
};

const fn = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '—');

const fdp = (s, e, x) => {
  const a = Number(e), b = Number(x);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(a > 0)) return '—';
  const d = s === 'LONG' ? ((b - a) / a) * 100 : ((a - b) / a) * 100;
  return (d >= 0 ? '+' : '') + d.toFixed(2) + '%';
};

export function signalMessage(item, id, regime) {
  const isL = item.side === 'LONG';
  const ref = isL ? item.entryHigh : item.entryLow;
  const tps = Array.isArray(item.takeProfits) ? item.takeProfits : [];

  const t1 = tps[0] ? `🎯 TP1: ${fp(tps[0].price)} (${fdp(item.side, ref, tps[0].price)})` : '';
  const t2 = tps[1] ? `🎯 TP2: ${fp(tps[1].price)} (${fdp(item.side, ref, tps[1].price)})` : '';
  const t3 = tps[2] ? `🚀 TP3: ${fp(tps[2].price)} (${fdp(item.side, ref, tps[2].price)})` : '';

  const icon = isL ? '🟢 LONG' : '🔴 SHORT';
  const vipBadge = item.entryChecklist?.badgeLabel ? ` [${item.entryChecklist.badgeLabel}]` : '';
  const strVsBtc = item.strengthVsBtc ?? '';

  return [
    `🟣 شکار ساختاری | ${icon} | #${item.symbol} (امتیاز: ${fn(item.score, 0)})${vipBadge}`,
    `📌 ستاپ: ${item.statusLabel || item.setup || 'واکنش سقف/کف'}`,
    strVsBtc ? `💪 قدرت vs BTC: ${strVsBtc}` : '',
    '━━━━━━━━━━━━━━━━━━',
    `🎯 محدوده ورود: ${fp(item.entryLow)} تا ${fp(item.entryHigh)} (فعلی: ${fp(item.lastCheckedPrice ?? item.price)})`,
    `🛑 حد ضرر محافظ: ${fp(item.stopLoss)} (${fdp(item.side, ref, item.stopLoss)})`,
    [t1, t2].filter(Boolean).join(' | '),
    [t3, `⚖️ ریوارد: ${fn(item.riskRewardToTp2 ?? item.riskRewardToTp1)}R`].filter(Boolean).join(' | '),
  ].filter(Boolean).join('\n');
}
