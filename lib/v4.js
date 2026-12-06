'use strict';
const fs = require('fs');
const path = require('path');
const { Markup } = require('telegraf');
const rich = require('./rich');

const QRIS_URL = 'https://cdn.phototourl.com/member/2026-11-04-0d7af3c4-3524-4c6d-9aea-4d08f4355ad3.jpg';
const MENU_IMAGE_URL = 'https://cdn.phototourl.com/member/2026-11-04-bd3663a7-bf4c-4540-9afb-eb4a684621d1.jpg';
const PAYMENT_NUMBER = '08812868028';
const PROMO_DB = path.join(__dirname, '..', 'database', 'antipromosi.json');
const pendingToUrl = new Map();
const seenUsers = new Map();
const promoState = new Map();
const CHAT_PERMS = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_change_info: false,
  can_invite_users: true,
  can_pin_messages: false,
  can_manage_topics: false
};
const LOCKED_PERMS = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false
};

function loadPromo() {
  try { const x = JSON.parse(fs.readFileSync(PROMO_DB, 'utf8')); return x && typeof x === 'object' ? x : {}; }
  catch (_) { return {}; }
}
let promoDb = loadPromo();
function savePromo() { try { fs.writeFileSync(PROMO_DB, JSON.stringify(promoDb, null, 2)); } catch (e) { console.error('[V4 PROMO DB]', e.message); } }
function isGroup(ctx) { return ['group', 'supergroup'].includes(ctx.chat?.type); }
function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function groupMenuKeyboard(rgb) {
  return Markup.inlineKeyboard([
    [rgb('🔇 Mute', 'v4_help_mute'), rgb('🔊 Unmute', 'v4_help_unmute')],
    [rgb('🔕 Mute All', 'v4_help_muteall'), rgb('🔔 Unmute All', 'v4_help_unmuteall')],
    [rgb('🚪 Kick', 'v4_help_kick'), rgb('⬆️ Promote', 'v4_help_promote')],
    [rgb('🛡️ Anti Promosi', 'v4_help_antipromosi'), rgb('💳 PTPT', 'v4_help_ptpt')],
    [rgb('⬅️ Owner Menu', 'owner_menu')]
  ]);
}
function paymentKeyboard(rgb) {
  return Markup.inlineKeyboard([
    [rgb('🧾 QRIS', 'v4_pay_qris'), rgb('💵 DANA', 'v4_pay_dana'), rgb('💙 GOPAY', 'v4_pay_gopay')],
    [rgb('⬅️ Kembali ke Menu', 'menu')]
  ]);
}
function urlKeyboard(rgb) { return Markup.inlineKeyboard([[rgb('❌ Batal', 'v4_url_cancel')], [rgb('⬅️ Tools', 'tools_menu')]]); }
function getTarget(ctx, args) {
  const replyId = ctx.message?.reply_to_message?.from?.id;
  if (replyId) return String(replyId);
  const ent = ctx.message?.entities || [];
  const mention = ent.find(e => e.type === 'text_mention');
  if (mention?.user?.id) return String(mention.user.id);
  const first = String(args[0] || '').replace(/^@/, '').trim().toLowerCase();
  if (/^\d+$/.test(first)) return first;
  if (first) {
    const users = seenUsers.get(String(ctx.chat.id));
    if (users) for (const [id, username] of users) if (username && username.toLowerCase() === first) return id;
  }
  return null;
}
async function ensureAdmin(ctx, isOwner) {
  if (isOwner(ctx.from?.id)) return true;
  if (!isGroup(ctx)) { await ctx.reply('❌ Command ini hanya bisa digunakan di grup.'); return false; }
  try {
    const member = await ctx.telegram.getChatMember(ctx.chat.id, ctx.from.id);
    if (['creator', 'administrator'].includes(member.status)) return true;
  } catch (_) {}
  await ctx.reply('❌ Command ini hanya untuk admin grup.');
  return false;
}
function userMention(id, name = 'pengguna') { return `<a href="tg://user?id=${esc(id)}">${esc(name)}</a>`; }

function register({ bot, rgbCallback, isOwner, safeAnswer }) {
  // PAYMENT
  bot.action('v4_payment', async ctx => {
    await safeAnswer(ctx);
    await rich.send(ctx.chat.id, { richHtml: '<h2>💳 PAYMENT</h2><blockquote>Pilih metode pembayaran yang tersedia. Setelah transfer, kirim bukti ke owner.</blockquote>', keyboard: paymentKeyboard(rgbCallback) });
  });
  bot.action('v4_pay_qris', async ctx => {
    await safeAnswer(ctx, 'QRIS');
    try { await ctx.replyWithPhoto(QRIS_URL, { caption: 'INI QRIS OWNER!!' }); }
    catch (e) { console.error('[V4 QRIS]', e.message); await ctx.reply('QRIS tidak dapat dimuat. Coba lagi nanti.'); }
  });
  for (const [key, label] of [['dana','DANA'], ['gopay','GOPAY']]) {
    bot.action(`v4_pay_${key}`, async ctx => {
      await safeAnswer(ctx, label);
      await rich.send(ctx.chat.id, { tg: `<b>${label}:</b>\n<code>${PAYMENT_NUMBER}</code>\n\n<b>SERTAKAN BUKTI TF!!</b>` });
    });
  }

  // GRUP MNU: daftar command langsung terlihat, thumbnail + tombol kembali.
  bot.action('v4_group_menu', async ctx => {
    await safeAnswer(ctx);
    if (!isOwner(ctx.from.id)) return rich.send(ctx.chat.id, { tg: '❌ Menu ini khusus owner bot.' });
    const html = `
<h1>👥 GRUP MNU</h1>
<p><b>DAFTAR COMMAND MODERASI GRUP</b></p>
<blockquote>Pastikan bot menjadi admin grup dan memiliki izin yang diperlukan.</blockquote>
<p><b>🔇 /mute</b><br/>Membatasi pesan anggota. Reply pesan target dengan <code>/mute</code>, atau gunakan <code>/mute @username</code> jika ID target sudah dikenali bot.</p>
<p><b>🔊 /unmute</b><br/>Membuka kembali batasan anggota. Gunakan reply pesan target atau username yang sudah dikenali bot.</p>
<p><b>🔕 /muteall</b><br/>Mengunci pesan untuk anggota biasa di grup. Admin grup tetap dapat mengirim pesan.</p>
<p><b>🔔 /unmuteall</b><br/>Membuka kembali izin mengirim pesan untuk anggota biasa.</p>
<p><b>🚪 /kick</b><br/>Mengeluarkan anggota dari grup. Reply pesan target atau gunakan username yang telah dikenali bot.</p>
<p><b>⬆️ /promote</b><br/>Mempromosikan anggota menjadi admin. Bot harus memiliki izin untuk mempromosikan anggota.</p>
<p><b>🛡️ /antipomosi</b><br/><code>/antipomosi</code> untuk melihat status, <code>/antipomosi on</code> untuk menyalakan, dan <code>/antipomosi off</code> untuk mematikan.</p>
<p><b>💳 /ptpt</b><br/>Mengunci pesan anggota biasa, lalu mengirim QRIS dan instruksi pembayaran ke grup.</p>
<footer>© TZUYA BOT · GROUP TOOLS</footer>`;
    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('⬅️ BACK', 'owner_menu')]
    ]);
    return rich.send(ctx.chat.id, {
      richHtml: html,
      image: MENU_IMAGE_URL,
      keyboard
    });
  });
  const help = {
    mute: 'Balas pesan anggota dengan /mute, atau gunakan /mute @username jika bot sudah mengenali ID-nya.',
    unmute: 'Balas pesan anggota dengan /unmute, atau gunakan /unmute @username jika bot sudah mengenali ID-nya.',
    muteall: 'Gunakan /muteall untuk mengunci pesan anggota biasa. Admin grup tetap dapat mengirim pesan.',
    unmuteall: 'Gunakan /unmuteall untuk mengizinkan kembali pesan anggota biasa.',
    kick: 'Balas pesan anggota dengan /kick, atau gunakan /kick @username jika bot sudah mengenali ID-nya.',
    promote: 'Balas pesan anggota dengan /promote, atau gunakan /promote @username jika bot sudah mengenali ID-nya.',
    antipomosi: 'Status: /antipomosi · Aktifkan: /antipomosi on · Matikan: /antipomosi off',
    ptpt: 'Gunakan /ptpt untuk mengunci chat anggota biasa dan mengirim QRIS beserta instruksi pembayaran.'
  };
  for (const [key, message] of Object.entries(help)) {
    bot.action(`v4_help_${key}`, async ctx => { await safeAnswer(ctx); await rich.send(ctx.chat.id, { tg: `<b>📘 /${key}</b>\n\n${esc(message)}` }); });
  }

  // TO URL prompt and image upload
  bot.action('v4_tool_tourl', async ctx => {
    await safeAnswer(ctx, 'Kirim foto untuk diproses');
    pendingToUrl.set(`${ctx.chat.id}:${ctx.from.id}`, Date.now() + 10 * 60 * 1000);
    await rich.send(ctx.chat.id, { richHtml: '<h2>🔗 TO URL</h2><blockquote>SILAHKAN KIRIM FOTO ANDA YANG INGIN DI UBAH MENJADI URL</blockquote><p>⏳ Sesi berlaku 10 menit.</p>', keyboard: urlKeyboard(rgbCallback) });
  });
  bot.action('v4_url_cancel', async ctx => { pendingToUrl.delete(`${ctx.chat.id}:${ctx.from.id}`); await safeAnswer(ctx, 'Dibatalkan'); await rich.send(ctx.chat.id, { tg: '❌ Proses TO URL dibatalkan.' }); });

  bot.on('message', async (ctx, next) => {
    if (isGroup(ctx) && ctx.from) {
      const chatId = String(ctx.chat.id);
      if (!seenUsers.has(chatId)) seenUsers.set(chatId, new Map());
      seenUsers.get(chatId).set(String(ctx.from.id), ctx.from.username || '');
    }
    const key = `${ctx.chat?.id}:${ctx.from?.id}`;
    if (!pendingToUrl.has(key)) return next();
    if (pendingToUrl.get(key) < Date.now()) { pendingToUrl.delete(key); return next(); }
    const photos = ctx.message?.photo;
    if (!photos?.length) {
      if (ctx.message?.text?.startsWith('/')) return next();
      await ctx.reply('⚠️ Silakan kirim foto sebagai gambar, bukan file dokumen.');
      return;
    }
    pendingToUrl.delete(key);
    const status = await ctx.reply('⬇️⬇️⬇️\n⏳ Mengunggah foto ke PhotoToURL…');
    try {
      const photo = photos[photos.length - 1];
      const fileUrl = await ctx.telegram.getFileLink(photo.file_id);
      const source = await fetch(fileUrl.href);
      if (!source.ok) throw new Error(`Gagal mengunduh foto Telegram (${source.status})`);
      const bytes = Buffer.from(await source.arrayBuffer());
      if (bytes.length > 10 * 1024 * 1024) throw new Error('Ukuran foto terlalu besar (maksimal 10 MB).');
      const mime = 'image/jpeg';
      if (bytes.length > 2 * 1024 * 1024) throw new Error('PhotoToURL versi gratis membatasi foto hingga 2 MB. Kirim foto yang lebih kecil.');
      const url = await uploadPhotoToUrlWithBrowser(bytes, mime);
      try { await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, '⬇️⬇️⬇️\n⬇️⬇️\n⬇️\n✅ Upload selesai!'); } catch (_) {}
      await ctx.reply(`🔗 <b>URL FOTO BERHASIL DIBUAT</b>\n\n<code>${esc(url)}</code>`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[{ text: '🌐 Buka URL', url }]]) });
    } catch (e) {
      console.error('[V4 TO URL]', e.message || e);
      await ctx.reply(`❌ TO URL gagal. ${esc(e.message || 'Coba lagi nanti.')}`);
    }
  });
  async function uploadPhotoToUrlWithBrowser(bytes, mime) {
    let pw;
    try { pw = require('playwright'); } catch (_) {
      try { pw = require('playwright-core'); } catch (__) {
        throw new Error('Komponen browser belum terpasang. Jalankan npm install lalu npx playwright install chromium.');
      }
    }
    const tmp = path.join(require('os').tmpdir(), `tzuya-tourl-${process.pid}-${Date.now()}.jpg`);
    let browser;
    try {
      fs.writeFileSync(tmp, bytes);
      const webCfg = require('../config').tools?.web || {};
      browser = await pw.chromium.launch({
        headless: true,
        ...(webCfg.executablePath ? { executablePath: webCfg.executablePath } : {}),
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
      });
      const page = await browser.newPage({ acceptDownloads: true });
      page.setDefaultTimeout(20000);
      await page.goto('https://phototourl.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      const fileInput = page.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 20000 });
      const before = await page.locator('a[href^="http"], input, textarea').evaluateAll(nodes => nodes.map(n => n.href || n.value || '').filter(Boolean));
      await fileInput.setInputFiles(tmp);
      // Some versions upload immediately; others require pressing Upload Image.
      await page.waitForTimeout(1200);
      const uploadButton = page.getByRole('button', { name: /upload image|upload photo|upload/i }).first();
      try { if (await uploadButton.isVisible({ timeout: 1500 })) await uploadButton.click({ timeout: 3000 }); } catch (_) {}
      const deadline = Date.now() + 55000;
      while (Date.now() < deadline) {
        const candidates = await page.locator('a[href^="http"], input, textarea').evaluateAll(nodes => nodes.map(n => ({ value: n.href || n.value || '', text: (n.innerText || n.textContent || '').trim() })));
        for (const item of candidates) {
          const value = String(item.value || '').trim();
          if (!/^https?:\/\//i.test(value) || before.includes(value)) continue;
          if (/phototourl\.com\/$/i.test(value) || /github\.com|twitter\.com|facebook\.com|instagram\.com/i.test(value)) continue;
          if (/phototourl\.com/i.test(value) && !/(\/member\/|\/uploads?\/|\/image\/|\/i\/|cdn\.)/i.test(value)) continue;
          if (/\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(value) || /(\/member\/|\/uploads?\/|\/image\/|\/i\/|cdn\.)/i.test(value)) return value;
        }
        const bodyText = await page.locator('body').innerText().catch(() => '');
        const urls = bodyText.match(/https?:\/\/[^\s<>"']+/g) || [];
        for (const value0 of urls) {
          const value = value0.replace(/[),.]+$/, '');
          if (/phototourl\.com/i.test(value) && /(\/member\/|\/uploads?\/|\/image\/|\/i\/|cdn\.)/i.test(value)) return value;
        }
        await page.waitForTimeout(1000);
      }
      throw new Error('PhotoToURL tidak mengembalikan tautan. Pastikan situs dapat dibuka dari hosting dan kuota upload belum habis.');
    } catch (e) {
      const msg = String(e?.message || e);
      if (/executable|browserType\.launch|chromium/i.test(msg) && /not found|executable|install/i.test(msg)) {
        throw new Error('Chromium belum terpasang di hosting. Jalankan: npx playwright install chromium');
      }
      throw new Error(msg.slice(0, 220));
    } finally {
      if (browser) await browser.close().catch(() => {});
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  }

  function findUrl(obj, depth = 0) {
    if (!obj || depth > 5) return null;
    if (typeof obj === 'string' && /^https?:\/\//i.test(obj) && /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(obj)) return obj;
    if (typeof obj !== 'object') return null;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && /^https?:\/\//i.test(v) && /(url|link|src|image|path|direct)/i.test(k)) return v;
      const found = findUrl(v, depth + 1); if (found) return found;
    }
    return null;
  }

  // Moderation commands: admin/owner only, target member by reply or known ID.
  async function targetCommand(ctx, action) {
    if (!await ensureAdmin(ctx, isOwner)) return;
    if (!isGroup(ctx)) return ctx.reply('❌ Gunakan command ini di grup.');
    const args = String(ctx.message?.text || '').split(/\s+/).slice(1);
    const id = getTarget(ctx, args);
    if (!id) return ctx.reply('⚠️ Target tidak ditemukan. Reply pesan target dengan command, atau gunakan ID pengguna. Bot tidak bisa mencari semua @username secara langsung.');
    try {
      if (action === 'mute') await ctx.telegram.restrictChatMember(ctx.chat.id, Number(id), { permissions: { ...LOCKED_PERMS }, use_independent_chat_permissions: true });
      if (action === 'unmute') await ctx.telegram.restrictChatMember(ctx.chat.id, Number(id), { permissions: { ...CHAT_PERMS }, use_independent_chat_permissions: true });
      if (action === 'kick') { await ctx.telegram.banChatMember(ctx.chat.id, Number(id)); await ctx.telegram.unbanChatMember(ctx.chat.id, Number(id), { only_if_banned: true }); }
      if (action === 'promote') await ctx.telegram.promoteChatMember(ctx.chat.id, Number(id), { can_manage_chat: true, can_delete_messages: true, can_manage_video_chats: true, can_restrict_members: true, can_promote_members: false, can_change_info: true, can_invite_users: true, can_pin_messages: true, can_manage_topics: true });
      return ctx.reply(`✅ Berhasil menjalankan /${action} untuk ID <code>${esc(id)}</code>.`, { parse_mode: 'HTML' });
    } catch (e) { return ctx.reply(`❌ Gagal /${action}. Pastikan bot admin dan memiliki izin yang sesuai.\n${esc(e.description || e.message || '')}`); }
  }
  for (const action of ['mute', 'unmute', 'kick', 'promote']) bot.command(action, ctx => targetCommand(ctx, action));
  bot.command('muteall', async ctx => {
    if (!await ensureAdmin(ctx, isOwner)) return;
    if (!isGroup(ctx)) return ctx.reply('❌ Gunakan command ini di grup.');
    try { await ctx.telegram.setChatPermissions(ctx.chat.id, LOCKED_PERMS); await ctx.reply('🔇 <b>CHAT DIKUNCI</b>\nAnggota biasa tidak dapat mengirim pesan. Admin tetap dapat mengirim pesan.', { parse_mode: 'HTML' }); }
    catch (e) { await ctx.reply(`❌ Gagal mengunci chat. Pastikan bot admin. ${esc(e.description || e.message || '')}`); }
  });
  bot.command('unmuteall', async ctx => {
    if (!await ensureAdmin(ctx, isOwner)) return;
    if (!isGroup(ctx)) return ctx.reply('❌ Gunakan command ini di grup.');
    try { await ctx.telegram.setChatPermissions(ctx.chat.id, CHAT_PERMS); await ctx.reply('🔊 <b>CHAT DIBUKA</b>\nIzin pesan anggota biasa diaktifkan kembali.', { parse_mode: 'HTML' }); }
    catch (e) { await ctx.reply(`❌ Gagal membuka chat. ${esc(e.description || e.message || '')}`); }
  });

  // Anti promotion: enabled per group; third detected promotion triggers mute.
  bot.command('antipomosi', async ctx => {
    if (!await ensureAdmin(ctx, isOwner)) return;
    if (!isGroup(ctx)) return ctx.reply('❌ Gunakan command ini di grup.');
    const args = String(ctx.message?.text || '').trim().split(/\s+/).slice(1);
    const id = String(ctx.chat.id);
    if (!args.length) return ctx.reply(promoDb[id]?.enabled ? 'ANTI PROMOSI SEDANG BERJALAN' : 'ANTI PROMOSI SEDANG MATI');
    if (args[0].toLowerCase() === 'on') { promoDb[id] = { ...(promoDb[id] || {}), enabled: true, counts: promoDb[id]?.counts || {} }; savePromo(); return ctx.reply('✅ ANTI PROMOSI SEDANG BERJALAN'); }
    if (args[0].toLowerCase() === 'off') { promoDb[id] = { ...(promoDb[id] || {}), enabled: false, counts: promoDb[id]?.counts || {} }; savePromo(); return ctx.reply('🔕 ANTI PROMOSI DIMATIKAN'); }
    return ctx.reply('Cara pakai: /antipomosi on atau /antipomosi off');
  });
  bot.on('text', async (ctx, next) => {
    if (!isGroup(ctx) || !ctx.from || ctx.from.is_bot || ctx.message?.text?.startsWith('/')) return next();
    const state = promoDb[String(ctx.chat.id)];
    if (!state?.enabled) return next();
    const text = ctx.message.text || '';
    const entities = ctx.message.entities || [];
    const promotional = /https?:\/\/|www\.|t\.me\/|telegram\.me\/|wa\.me\/|whatsapp\.com\/|joinchat|bit\.ly\//i.test(text) || entities.some(e => ['url', 'text_link'].includes(e.type));
    if (!promotional) return next();
    try { await ctx.deleteMessage(); } catch (_) {}
    const chatId = String(ctx.chat.id), userId = String(ctx.from.id);
    if (!state.counts) state.counts = {};
    state.counts[userId] = Number(state.counts[userId] || 0) + 1;
    savePromo();
    const count = state.counts[userId];
    if (count >= 3) {
      try { await ctx.telegram.restrictChatMember(ctx.chat.id, ctx.from.id, { permissions: { ...LOCKED_PERMS }, use_independent_chat_permissions: true }); } catch (e) { console.error('[V4 PROMO MUTE]', e.message); }
      await ctx.reply(`🚫 ${userMention(ctx.from.id, ctx.from.first_name || 'Anggota')} JAN PROMOSI HAMA\nPelanggaran ke-${count}; mute otomatis dicoba.`, { parse_mode: 'HTML' });
    } else {
      await ctx.reply(`⚠️ ${userMention(ctx.from.id, ctx.from.first_name || 'Anggota')} JAN PROMOSI HAMA\nPeringatan ${count}/3.`, { parse_mode: 'HTML' });
    }
  });

  // PTPT: no impossible mass-mention; locks regular members and sends payment card.
  bot.command('ptpt', async ctx => {
    if (!await ensureAdmin(ctx, isOwner)) return;
    if (!isGroup(ctx)) return ctx.reply('❌ Gunakan command ini di grup.');
    try {
      await ctx.telegram.setChatPermissions(ctx.chat.id, LOCKED_PERMS);
      const who = userMention(ctx.from.id, ctx.from.first_name || 'pemilik grup');
      await ctx.replyWithPhoto(QRIS_URL, { caption: `💳 <b>SILAHKAN PTPT 2K</b>\n\nKirim bukti pembayaran ke ${who} agar bisa C PANEL.\n\nAdmin grup tetap dapat mengirim pesan.`, parse_mode: 'HTML' });
    } catch (e) { await ctx.reply(`❌ PTPT gagal. Pastikan bot admin dan boleh mengirim foto/mengubah izin grup. ${esc(e.description || e.message || '')}`); }
  });
}
module.exports = { register, MENU_IMAGE_URL };
