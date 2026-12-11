// =====================================================================
// RICH MESSAGE HELPER (v3)
// Semua pesan bot dikirim lewat sendRichMessage / editMessageText(rich_message).
// Jika Rich API gagal (mis. endpoint belum mendukung), otomatis fallback ke
// pesan HTML Telegram biasa supaya bot tidak pernah diam.
// =====================================================================
const config = require('../config');

let telegram = null;
let failStreak = 0;
let disabledUntil = 0;

function init(tg) { telegram = tg; }

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const ALLOWED_TAG = /(<\/?(?:b|i|u|s|em|strong|code|pre|a|tg-spoiler)(?:\s[^<>]*)?>)/gi;

function fixText(part) {
  return part
    .replace(/&(?!(?:amp|lt|gt|quot|#\d+);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// level 1-2: b/i/u/s/code/a dipertahankan. level 3: hanya b dan i.
function inline(src, level) {
  let text = String(src ?? '').replace(/\r/g, '').replace(/^\n+|\n+$/g, '');
  const keep = level >= 3 ? /^<\/?(?:b|i)>$/i : null;
  const out = text.split(ALLOWED_TAG).map((part, i) => {
    if (i % 2 === 0) return fixText(part);
    if (keep) return keep.test(part) ? part : '';
    return part;
  }).join('');
  return out.split('\n').join('<br/>');
}

// Baca baris "Label : Nilai" (satu per baris) menjadi pasangan [label, nilai].
// Dipakai untuk mengubah blockquote berisi data menjadi tabel seperti rich.js.
function kvRows(text) {
  const lines = String(text ?? '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const rows = [];
  for (const line of lines) {
    const plain = stripTags(line).trim();
    const idx = plain.indexOf(':');
    if (idx < 1 || idx > 32) return null;
    const key = plain.slice(0, idx).trim();
    const value = plain.slice(idx + 1).trim();
    if (!key || !value) return null;
    rows.push([key, value]);
  }
  return rows;
}

function kvTable(rows, heading) {
  const left = heading && heading.length <= 20 ? heading.toUpperCase() : 'INFORMASI';
  return table([left, 'NILAI'], rows);
}

function footerHtml() {
  const footer = String(config.richFooter || '').trim();
  return footer ? `<p><i>${fixText(footer)}</i></p>` : '';
}

// Ubah caption gaya Telegram-HTML menjadi body Rich HTML berbasis BLOK:
// judul (<h1>), subjudul yang hanya berisi <b> (<h2>), tabel key:value,
// kutipan (<blockquote>), pemisah (<hr/>), dan paragraf.
// level 1/2 = struktur penuh, level 3 = disederhanakan.
function tgToRichBody(tg, level = 1) {
  const text = String(tg ?? '').replace(/\r/g, '');
  const parts = [];
  const re = /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ t: 'p', s: text.slice(last, m.index) });
    parts.push({ t: 'q', s: m[1] });
    last = re.lastIndex;
  }
  if (last < text.length) parts.push({ t: 'p', s: text.slice(last) });

  const html = [];
  let first = true;
  let heading = '';
  for (const part of parts) {
    if (part.t === 'q') {
      const rows = level < 3 ? kvRows(part.s) : null;
      if (rows) {
        html.push(kvTable(rows, heading));
        first = false;
        continue;
      }
      const body = inline(part.s, level);
      if (!body) continue;
      html.push(level >= 3 ? `<p>${body}</p>` : `<blockquote>${body}</blockquote>`);
      first = false;
      continue;
    }
    for (const para of part.s.split(/\n{2,}/)) {
      const raw = para.replace(/^\n+|\n+$/g, '');
      if (!raw.trim()) continue;
      const plain = stripTags(raw).trim();
      if (/^(?:[-─━_=]{3,}|—{3,})$/.test(plain)) {
        html.push('<hr/>');
        continue;
      }
      if (first && !raw.includes('\n') && plain.length <= 60) {
        html.push(`<h1>${inline(raw, level)}</h1>`);
        heading = plain;
        first = false;
        continue;
      }
      if (!raw.includes('\n') && plain.length <= 60 && /^\s*<b>[\s\S]*<\/b>\s*$/.test(raw)) {
        html.push(`<h2>${inline(raw, level)}</h2>`);
        heading = plain;
        first = false;
        continue;
      }
      html.push(`<p>${inline(raw, level)}</p>`);
      first = false;
    }
  }
  return html.join('') || '<p>-</p>';
}

function wrapDoc(body, image) {
  const img = image && /^https?:\/\//i.test(image) ? `<img src="${esc(image)}" width="600"/>` : '';
  return `${img}${body}`;
}

function table(headers, rows) {
  return '<table bordered striped>' +
    `<tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>` +
    rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('') +
    '</table>';
}

// Blok <details> dengan judul <summary> (seperti "Info Menu Bot" di rich.js)
function details(title, items) {
  const li = (items || []).map((i) => `<li>${esc(i)}</li>`).join('');
  return `<details><summary><h2>${esc(title)}</h2></summary><ul>${li}</ul></details>`;
}

// Footer kredit di bagian bawah kartu
function footer(text, url) {
  const inner = url ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text);
  return `<footer>© Created by ${inner}</footer>`;
}

function stripTags(html) {
  return String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function toTelegramHtml(html) {
  let out = String(html || '');
  // Convert tables to neat blockquote lines with proper spacing
  out = out.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, inner) => {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let m;
    while ((m = trRe.exec(inner))) {
      const cells = [];
      const tdRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let c;
      while ((c = tdRe.exec(m[1]))) {
        cells.push(c[1].replace(/<[^>]+>/g, '').trim());
      }
      if (cells.length) rows.push(cells);
    }
    if (rows.length <= 1) return `\n${rows.map((r) => `<b>${r.join(' | ')}</b>`).join('\n')}\n`;
    const bodyRows = rows.slice(1).map((r) => (r.length === 2 ? `• <b>${r[0]}</b>: ${r[1]}` : `• ${r.join(' · ')}`));
    return `\n<blockquote>${bodyRows.join('\n')}</blockquote>\n`;
  });
  out = out
    .replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, '\n<b>$1</b>\n\n')
    .replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, '$1\n')
    .replace(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi, '\n<i>$1</i>')
    .replace(/<details\b[^>]*>([\s\S]*?)<\/details>/gi, '$1\n')
    .replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, '\n<b>$1</b>\n')
    .replace(/<ul\b[^>]*>|<\/ul>/gi, '')
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '• $1\n')
    .replace(/<hr\s*\/?>/gi, '\n━━━━━━━━━━━━━━━━━━━━\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/blockquote>\s*<blockquote>/gi, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return out;
}

function markupOf(keyboard) {
  if (!keyboard) return undefined;
  if (keyboard.reply_markup) return keyboard.reply_markup;
  if (keyboard.inline_keyboard || keyboard.force_reply || keyboard.remove_keyboard) return keyboard;
  return undefined;
}

function available() { return Date.now() >= disabledUntil; }

function noteFailure(error) {
  const msg = String(error?.message || '');
  if (error?.code === 404 && !/chat not found|message to edit|message to delete/i.test(msg)) {
    failStreak += 1;
    if (failStreak >= 3) {
      disabledUntil = Date.now() + 10 * 60 * 1000;
      failStreak = 0;
      console.error('[RICH] Endpoint Rich Message tidak tersedia, fallback HTML biasa selama 10 menit.');
    }
  }
}

async function call(method, payload) {
  const base = String(config.richApiBase || 'https://api.telegram.org').replace(/\/+$/, '');
  const token = String(config.botToken || '').trim();
  const response = await fetch(`${base}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) {
    const err = new Error(data.description || `Rich Message API gagal (${response.status})`);
    err.code = data.error_code || response.status;
    err.retryAfter = data.parameters?.retry_after;
    throw err;
  }
  failStreak = 0;
  return data.result;
}

// Level degradasi: 1 = penuh + gambar, 2 = penuh tanpa gambar, 3 = sederhana tanpa gambar.
let preferredLevel = 1;
let preferredSince = Date.now();
let lastError = null;
const stats = { ok: 0, fail: 0, byLevel: { 1: 0, 2: 0, 3: 0 } };

function buildHtml(opts, level = 1) {
  const image = level === 1 ? opts.image : '';
  if (opts.richHtml) {
    return level >= 3
      ? wrapDoc(tgToRichBody(stripTags(opts.richHtml), 3) + footerHtml(), image)
      : wrapDoc(opts.richHtml + footerHtml(), image);
  }
  return wrapDoc(tgToRichBody(opts.tg, level) + footerHtml(), image);
}

function levelOrder() {
  if (Date.now() - preferredSince > 15 * 60 * 1000) { preferredLevel = 1; preferredSince = Date.now(); }
  return [1, 2, 3].filter((l) => l >= preferredLevel);
}

function recordSuccess(level) {
  stats.ok += 1; stats.byLevel[level] += 1;
  if (level !== preferredLevel) { preferredLevel = level; preferredSince = Date.now(); }
}

function recordError(level, method, error) {
  stats.fail += 1;
  lastError = { at: new Date().toISOString(), level, method, message: String(error?.message || error) };
  console.error(`[RICH ${method} L${level}]`, lastError.message);
}

// Kirim lewat Rich saja. Mengembalikan message atau null bila semua level gagal.
async function trySend(chatId, opts = {}) {
  if (!available()) return null;
  for (const level of levelOrder()) {
    try {
      const payload = { chat_id: chatId, rich_message: { html: buildHtml(opts, level) } };
      const markup = markupOf(opts.keyboard);
      if (markup) payload.reply_markup = markup;
      if (opts.replyTo) payload.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
      const result = await call('sendRichMessage', payload);
      recordSuccess(level);
      return result;
    } catch (error) {
      noteFailure(error);
      recordError(level, 'send', error);
      if (error.code === 429 || error.code === 403 || /chat not found|bot was blocked|kicked/i.test(String(error.message))) return null;
    }
  }
  return null;
}

async function send(chatId, opts = {}) {
  const rawHtml = String(opts.tg || '');
  const hasExpandable = /<blockquote\b[^>]*expandable/i.test(rawHtml);
  if (!opts.forceTelegramHtml && !hasExpandable) {
    const sent = await trySend(chatId, opts);
    if (sent) return sent;
  }
  const text = opts.tg ?? toTelegramHtml(opts.richHtml);
  const extra = { parse_mode: 'HTML', ...(markupOf(opts.keyboard) ? { reply_markup: markupOf(opts.keyboard) } : {}) };
  if (opts.replyTo) extra.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
  return telegram.sendMessage(chatId, text, extra);
}

// Edit lewat Rich saja. true bila berhasil.
async function tryEdit(chatId, messageId, opts = {}) {
  if (!available()) return false;
  for (const level of levelOrder()) {
    try {
      const payload = { chat_id: chatId, message_id: messageId, rich_message: { html: buildHtml(opts, level) } };
      const markup = markupOf(opts.keyboard);
      if (markup) payload.reply_markup = markup;
      await call('editMessageText', payload);
      recordSuccess(level);
      return true;
    } catch (error) {
      if (/message is not modified/i.test(String(error?.message))) return true;
      if (error.code === 429) return false; // jangan fallback saat kena rate limit
      noteFailure(error);
      recordError(level, 'edit', error);
      if (/message to edit not found|message can't be edited|chat not found/i.test(String(error.message))) return false;
    }
  }
  return false;
}

async function edit(chatId, messageId, opts = {}) {
  const rawHtml = String(opts.tg || '');
  const hasExpandable = /<blockquote\b[^>]*expandable/i.test(rawHtml);
  if (!opts.forceTelegramHtml && !hasExpandable && await tryEdit(chatId, messageId, opts)) return true;
  const text = opts.tg ?? toTelegramHtml(opts.richHtml);
  const extra = { parse_mode: 'HTML', ...(markupOf(opts.keyboard) ? { reply_markup: markupOf(opts.keyboard) } : {}) };
  try {
    await telegram.editMessageText(chatId, messageId, undefined, text, extra);
    return true;
  } catch (error) {
    const m = String(error?.message || '');
    if (m.includes('message is not modified')) return true;
    if (/no text in the message|there is no text/i.test(m)) {
      try {
        await telegram.editMessageCaption(chatId, messageId, undefined, text, extra);
        return true;
      } catch (_) { return false; }
    }
    return false;
  }
}

async function del(chatId, messageId) {
  if (!messageId) return false;
  try { await telegram.deleteMessage(chatId, messageId); return true; } catch (_) { return false; }
}

// Anti-spam transition: delete previous card first, then send the new one cleanly
async function replace(chatId, oldMessageId, opts = {}) {
  if (oldMessageId) {
    await module.exports.del(chatId, oldMessageId);
  }
  return module.exports.send(chatId, opts);
}

// Diagnosa: coba kirim beberapa contoh HTML dan laporkan hasil tiap-tiap-nya.
async function diagnose(chatId, image) {
  const cases = [
    ['Minimal <p>', '<p>Tes</p>'],
    ['Heading + p + b', '<h2>Judul</h2><p><b>Tebal</b> biasa</p>'],
    ['Blockquote', '<blockquote>Kutipan</blockquote>'],
    ['Blockquote + br', '<blockquote>Baris 1<br/>Baris 2</blockquote>'],
    ['Code + br', '<p>ID: <code>123</code><br/>Baris 2</p>'],
    ['Tabel', table(['A', 'B'], [['1', '2']])],
    ['Gambar header', '<p>Dengan gambar</p>', image]
  ];
  const lines = [];
  for (const [name, body, img] of cases) {
    try {
      await call('sendRichMessage', { chat_id: chatId, rich_message: { html: wrapDoc(body, img) } });
      lines.push(`OK    - ${name}`);
    } catch (error) {
      lines.push(`GAGAL - ${name}: ${String(error.message).slice(0, 110)}`);
    }
  }
  lines.push('', `Level aktif: ${preferredLevel} (1=penuh, 2=tanpa gambar, 3=sederhana)`,
    `Rich OK: ${stats.ok}, gagal: ${stats.fail}`,
    `Error terakhir: ${lastError ? `${lastError.method} L${lastError.level} - ${lastError.message.slice(0, 160)}` : '-'}`,
    `Endpoint: ${String(config.richApiBase || 'https://api.telegram.org')}`);
  return lines.join('\n');
}

module.exports = { init, esc, table, details, footer, wrapDoc, kvRows, tgToRichBody, stripTags, toTelegramHtml, markupOf, trySend, send, tryEdit, edit, del, replace, call, diagnose };
