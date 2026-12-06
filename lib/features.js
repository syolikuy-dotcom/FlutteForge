// =====================================================================
// FITUR v3: TOOLS (downtt, downig, downspoty, hd, hdvideo, downtthd)
//           MSG   (broadcast, sharemsg)
// Semua tampilan memakai Rich Message (lib/rich.js).
// =====================================================================
const fs = require('fs');
const { Markup } = require('telegraf');
const rich = require('./rich');
const tools = require('./tools');
const config = require('../config');

const MB = 1024 * 1024;
const T = () => config.tools || {};

const TOOLS = {
  downtt: { icon: '🎵', title: 'DOWNLOAD TIKTOK', input: 'link', host: 'tiktok', prompt: 'SILAHKAN KIRIM LINK VIDEO NYA DENGAN REPLY PESAN INI', desc: 'Video TikTok tanpa watermark' },
  downig: { icon: '📸', title: 'DOWNLOAD INSTAGRAM', input: 'link', host: 'instagram', prompt: 'SILAHKAN KIRIM LINK VIDEO NYA DENGAN REPLY PESAN INI', desc: 'Video Instagram' },
  downspoty: { icon: '🎧', title: 'DOWNLOAD SPOTIFY', input: 'link', host: 'spotify', prompt: 'SILAHKAN KIRIM LINK LAGU NYA DENGAN REPLY PESAN INI', desc: 'Lagu Spotify via link' },
  hd: { icon: '🖼️', title: 'HD FOTO', input: 'photo', prompt: 'SILAHKAN KIRIM FOTO YANG INGIN DI HD KAN DENGAN REPLY PESAN INI', desc: 'Naikkan resolusi & kualitas foto' },
  hdvideo: { icon: '🎬', title: 'HD VIDEO', input: 'video', prompt: 'SILAHKAN KIRIM VIDEO YANG INGIN DI HD KAN DENGAN REPLY PESAN INI', desc: 'Perbaiki kualitas video' },
  downtthd: { icon: '💎', title: 'DOWNLOAD TIKTOK HD', input: 'link', host: 'tiktok', prompt: 'SILAHKAN KIRIM LINK VIDEO NYA DENGAN REPLY PESAN INI', desc: 'TikTok HD 1080p & 60 FPS' }
};

const MSG = {
  broadcast: { icon: '📣', title: 'BROADCAST', prompt: 'SILAHKAN KIRIM PESAN YANG INGIN DI TERUSKAN KE PENGGUNA BOT DENGAN REPLY PESAN INI', desc: 'Kirim pesan ke semua pengguna bot' },
  sharemsg: { icon: '📨', title: 'SHARE MSG', prompt: 'SILAHKAN KIRIM PESAN YANG INGIN DI SHARE KE GRUP BOT DENGAN REPLY PESAN INI', desc: 'Kirim pesan ke semua grup bot' }
};

function register(api) {
  const { bot, rgbCallback, isOwner, safeAnswer, getUserIds, getGroupIds } = api;
  rich.init(bot.telegram);

  const pending = new Map();   // `${chatId}:${promptMsgId}` -> state
  const busyUsers = new Set();
  const ttl = () => Number(T().pendingTtlMs || 10 * 60 * 1000);

  function sweep() {
    const now = Date.now();
    for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  }
  setInterval(sweep, 60 * 1000).unref();

  const cancelKeyboard = () => Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'flow_cancel')]]);

  // --------------------------------------------------------------- menus
  function toolsKeyboard() {
    return Markup.inlineKeyboard([
      [rgbCallback('🎵 DownTT', 'tool_downtt'), rgbCallback('📸 DownIG', 'tool_downig')],
      [rgbCallback('🎧 DownSpoty', 'tool_downspoty'), rgbCallback('💎 DownTT HD', 'tool_downtthd')],
      [rgbCallback('🖼️ HD Foto', 'tool_hd'), rgbCallback('🎬 HD Video', 'tool_hdvideo')],
      [rgbCallback('🔗 TO URL', 'v4_tool_tourl')],
      [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
    ]);
  }

  function msgKeyboard() {
    return Markup.inlineKeyboard([
      [rgbCallback('📣 Broadcast', 'msg_broadcast'), rgbCallback('📨 Share Msg', 'msg_sharemsg')],
      [rgbCallback('⬅️ Owner Menu', 'owner_menu')]
    ]);
  }

  function toolsHtml() {
    const rows = Object.entries(TOOLS).map(([k, v]) => [`/${k}`, v.desc]);
    return '<h2>🧰 TOOLS</h2>' +
      '<blockquote>Pilih fitur lewat tombol di bawah, lalu ikuti instruksi bot.</blockquote>' +
      rich.table(['Command', 'Fungsi'], rows) +
      '<br/><blockquote>🔹 Bot akan meminta kamu me-reply pesan instruksi dengan link / file.</blockquote>';
  }

  function msgHtml() {
    const rows = Object.entries(MSG).map(([k, v]) => [`/${k}`, v.desc]);
    return '<h2>💬 MSG</h2>' +
      '<blockquote>Menu pesan massal khusus owner.</blockquote>' +
      rich.table(['Command', 'Fungsi'], rows) +
      '<br/><blockquote>🔹 Pesan diteruskan memakai copy, jadi tanpa label “Forwarded from”.</blockquote>';
  }

  async function showCard(ctx, html, keyboard, edit) {
    const chatId = ctx.chat.id;
    if (edit && ctx.callbackQuery?.message?.message_id) {
      const ok = await rich.edit(chatId, ctx.callbackQuery.message.message_id, { richHtml: html, keyboard });
      if (ok) return;
    }
    return rich.send(chatId, { richHtml: html, keyboard });
  }

  async function sendToolsMenu(ctx, edit = false) { return showCard(ctx, toolsHtml(), toolsKeyboard(), edit); }

  async function sendMsgMenu(ctx, edit = false) {
    if (!isOwner(ctx.from.id)) return rich.send(ctx.chat.id, { tg: '❌ Menu ini khusus owner.' });
    return showCard(ctx, msgHtml(), msgKeyboard(), edit);
  }

  // ------------------------------------------------------- prompt / pending
  async function askReply(ctx, kind, key, def) {
    const html = `<h2>${def.icon} ${rich.esc(def.title)}</h2>` +
      `<blockquote><b>${rich.esc(def.prompt)}</b></blockquote>` +
      `<p><i>Berlaku ${Math.round(ttl() / 60000)} menit. Tekan Batal untuk keluar.</i></p>`;
    const sent = await rich.send(ctx.chat.id, { richHtml: html, keyboard: cancelKeyboard(), replyTo: ctx.message?.message_id });
    pending.set(`${ctx.chat.id}:${sent.message_id}`, {
      kind, key, userId: String(ctx.from.id), chatId: ctx.chat.id, promptId: sent.message_id, expires: Date.now() + ttl()
    });
  }

  async function startTool(ctx, key) {
    const def = TOOLS[key];
    if (busyUsers.has(String(ctx.from.id))) {
      return rich.send(ctx.chat.id, { tg: '⏳ Proses kamu sebelumnya masih berjalan. Tunggu sampai selesai ya.', replyTo: ctx.message?.message_id });
    }
    // Shortcut: /downtt <link>
    if (def.input === 'link' && ctx.message?.text) {
      const inline = tools.extractUrl(ctx.message.text.split(/\s+/).slice(1).join(' '));
      if (inline) return runTool(ctx, key, { text: inline, replyTo: ctx.message.message_id });
    }
    return askReply(ctx, 'tool', key, def);
  }

  async function startMsg(ctx, key) {
    if (!isOwner(ctx.from.id)) return rich.send(ctx.chat.id, { tg: '❌ Command ini khusus owner.', replyTo: ctx.message?.message_id });
    return askReply(ctx, 'msg', key, MSG[key]);
  }

  // --------------------------------------------------------- animation core
  const frame = (n) => `⏳ <b>${n}</b>`;

  async function withAnimation(ctx, replyTo, job) {
    const chatId = ctx.chat.id;
    const status = await rich.send(chatId, { tg: frame(1), replyTo });
    let n = 1;
    let chain = Promise.resolve();
    const timer = setInterval(() => {
      n = (n % 5) + 1;
      const current = n;
      chain = chain.then(() => rich.tryEdit(chatId, status.message_id, { tg: frame(current) })).catch(() => {});
    }, Number(T().animationMs || 2000));
    try {
      const result = await job();
      clearInterval(timer);
      await chain;
      await rich.edit(chatId, status.message_id, { tg: '✅' });
      return { status, result };
    } catch (error) {
      clearInterval(timer);
      await chain;
      const msg = error instanceof tools.ToolError ? error.message : 'Terjadi kesalahan saat memproses.';
      if (!(error instanceof tools.ToolError)) console.error('[TOOL ERROR]', error);
      await rich.edit(chatId, status.message_id, { tg: `❌ <b>GAGAL</b>\n<blockquote>${rich.esc(msg)}</blockquote>` });
      return { status, error };
    }
  }

  const capEsc = (s) => rich.esc(String(s || '').slice(0, 300));
  const replyExtra = (replyTo) => (replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {});

  async function sendFile(ctx, kind, file, extra) {
    const chatId = ctx.chat.id;
    const src = { source: file };
    if (kind === 'video') return ctx.telegram.sendVideo(chatId, src, { supports_streaming: true, parse_mode: 'HTML', ...extra });
    if (kind === 'audio') return ctx.telegram.sendAudio(chatId, src, { parse_mode: 'HTML', ...extra });
    if (kind === 'photo') return ctx.telegram.sendPhoto(chatId, src, { parse_mode: 'HTML', ...extra });
    return ctx.telegram.sendDocument(chatId, src, { parse_mode: 'HTML', ...extra });
  }

  // ------------------------------------------------------------- run a tool
  async function getTelegramFile(ctx, fileId) {
    try {
      const link = await ctx.telegram.getFileLink(fileId);
      return await tools.download(link.toString(), { maxBytes: 20 * MB, ext: 'bin' });
    } catch (error) {
      if (/too big/i.test(String(error?.message))) throw new tools.ToolError('File terlalu besar. Maksimal 20MB untuk diproses bot.');
      throw error;
    }
  }

  function extractInput(def, msg) {
    if (def.input === 'link') {
      const url = tools.extractUrl(msg.text || msg.caption || '');
      return url ? { url } : null;
    }
    if (def.input === 'photo') {
      if (msg.photo?.length) return { fileId: msg.photo[msg.photo.length - 1].file_id };
      if (msg.document && /^image\//i.test(msg.document.mime_type || '')) return { fileId: msg.document.file_id };
      return null;
    }
    const v = msg.video || msg.animation || msg.video_note || (msg.document && /^video\//i.test(msg.document.mime_type || '') ? msg.document : null);
    return v ? { fileId: v.file_id } : null;
  }

  async function runTool(ctx, key, source) {
    const def = TOOLS[key];
    const userId = String(ctx.from.id);
    const replyTo = source.replyTo || ctx.message?.message_id;
    const input = source.text ? { url: tools.extractUrl(source.text) } : extractInput(def, ctx.message);
    const temp = [];

    busyUsers.add(userId);
    try {
      const { status, result, error } = await withAnimation(ctx, replyTo, async () => {
        if (def.input === 'link') {
          if (!tools.validateUrl(def.host, input.url)) throw new tools.ToolError(`Link bukan link ${def.host === 'tiktok' ? 'TikTok' : def.host === 'instagram' ? 'Instagram' : 'Spotify'} yang valid.`);
          if (key === 'downtt') return { kind: 'video', ...(await tools.downloadTiktok(input.url)) };
          if (key === 'downtthd') return { kind: 'video', ...(await tools.downloadTiktokHd(input.url)) };
          if (key === 'downig') { const r = await tools.downloadInstagram(input.url); return { ...r, kind: r.isImage ? 'photo' : 'video' }; }
          return { kind: 'audio', ...(await tools.downloadSpotify(input.url)) };
        }
        const src = await getTelegramFile(ctx, input.fileId);
        temp.push(src.file);
        if (key === 'hd') return { kind: 'photo', ...(await tools.enhancePhoto(src.file)) };
        const out = await tools.enhanceVideo(src.file, { provider: 'hdVideo' });
        return { kind: 'video', ...out };
      });

      if (error) return;
      temp.push(result.file);
      const chatId = ctx.chat.id;
      const extra = replyExtra(replyTo);

      if (key === 'downtt') extra.caption = `🎵 ${capEsc(result.title)}\n✅ <i>Tanpa watermark</i>`;
      else if (key === 'downtthd') {
        const p = result.probe;
        const spec = result.enhanced && p ? ` · ${Math.max(p.width, p.height) >= 1900 ? '1080p' : 'HD'}` : '';
        extra.caption = `💎 ${capEsc(result.title)}\n✅ <i>HD${spec}${result.enhanced ? ' · 60 FPS' : ''}</i>`;
      } else if (key === 'downig') extra.caption = `📸 ${capEsc(result.title) || 'Instagram'}`;
      else if (key === 'downspoty') { extra.title = result.title; extra.performer = result.artist || undefined; extra.caption = `🎧 ${capEsc(result.title)}${result.artist ? ' — ' + capEsc(result.artist) : ''}`; }
      else if (key === 'hd') extra.caption = '🖼️ <i>Foto sudah di-HD kan</i>';
      else if (key === 'hdvideo') extra.caption = '🎬 <i>Video sudah di-HD kan</i>';

      let sendKind = result.kind;
      if (sendKind === 'photo' && fs.statSync(result.file).size > 9.5 * MB) sendKind = 'document';
      await sendFile(ctx, sendKind, result.file, extra);
      if (key === 'hd' && sendKind === 'photo') {
        await ctx.telegram.sendDocument(chatId, { source: result.file, filename: 'hd.jpg' }, { caption: '📎 File asli tanpa kompresi', ...replyExtra(replyTo) }).catch(() => {});
      }
      await rich.del(chatId, status.message_id);
    } catch (error) {
      console.error('[TOOL SEND ERROR]', error.message || error);
      await rich.send(ctx.chat.id, { tg: '❌ Gagal mengirim hasil. Coba lagi nanti.', replyTo });
    } finally {
      busyUsers.delete(userId);
      tools.cleanup(temp);
    }
  }

  // -------------------------------------------------------------- msg flows
  async function runMsg(ctx, key, srcMessageId) {
    const chatId = ctx.chat.id;
    const targets = (key === 'broadcast' ? getUserIds() : getGroupIds())
      .map(String).filter((id) => id !== String(ctx.from.id) || key === 'sharemsg');
    const label = key === 'broadcast' ? 'pengguna' : 'grup';
    const status = await rich.send(chatId, { tg: `⏳ Mengirim ke <b>${targets.length}</b> ${label}...`, replyTo: srcMessageId });

    let ok = 0;
    const reasons = {};
    let failed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await ctx.telegram.copyMessage(target, chatId, srcMessageId);
          ok += 1;
          break;
        } catch (error) {
          const retry = error?.response?.parameters?.retry_after;
          if (retry && attempt < 2) { await new Promise((r) => setTimeout(r, (retry + 1) * 1000)); continue; }
          failed += 1;
          const reason = String(error?.response?.description || error?.message || 'unknown').replace(/^.*?:\s*/, '').slice(0, 60);
          reasons[reason] = (reasons[reason] || 0) + 1;
          break;
        }
      }
      if ((i + 1) % 25 === 0) {
        await rich.tryEdit(chatId, status.message_id, { tg: `⏳ Mengirim... <b>${i + 1}/${targets.length}</b>` });
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    const top = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r, c]) => [r, c]);
    const html = `<h2>${MSG[key].icon} ${MSG[key].title} SELESAI</h2>` +
      rich.table(['Informasi', 'Jumlah'], [['Total tujuan', targets.length], ['Berhasil', ok], ['Gagal', failed]]) +
      (top.length ? '<br/><b>Penyebab gagal</b>' + rich.table(['Alasan', 'Jumlah'], top) : '') +
      (key === 'broadcast' && failed ? '<br/><blockquote>Gagal umumnya karena user belum /start bot di private chat atau memblokir bot.</blockquote>' : '');
    await rich.edit(chatId, status.message_id, { richHtml: html, keyboard: Markup.inlineKeyboard([[rgbCallback('⬅️ Msg Menu', 'msg_menu')]]) });
  }

  // ------------------------------------------------------------- handlers
  for (const key of Object.keys(TOOLS)) {
    bot.command(key, async (ctx) => { try { await startTool(ctx, key); } catch (e) { console.error('[TOOL CMD]', e); } });
    bot.action(`tool_${key}`, async (ctx) => {
      await safeAnswer(ctx, TOOLS[key].title);
      try { await startTool(ctx, key); } catch (e) { console.error('[TOOL ACTION]', e); }
    });
  }
  for (const key of Object.keys(MSG)) {
    bot.command(key, async (ctx) => { try { await startMsg(ctx, key); } catch (e) { console.error('[MSG CMD]', e); } });
    bot.action(`msg_${key}`, async (ctx) => {
      await safeAnswer(ctx, MSG[key].title);
      try { await startMsg(ctx, key); } catch (e) { console.error('[MSG ACTION]', e); }
    });
  }

  bot.command('tools', (ctx) => sendToolsMenu(ctx).catch((e) => console.error('[TOOLS MENU]', e)));
  bot.command('msg', (ctx) => sendMsgMenu(ctx).catch((e) => console.error('[MSG MENU]', e)));
  bot.action('tools_menu', async (ctx) => { await safeAnswer(ctx); await sendToolsMenu(ctx, true); });
  bot.action('msg_menu', async (ctx) => { await safeAnswer(ctx); await sendMsgMenu(ctx, true); });

  bot.action('flow_cancel', async (ctx) => {
    const msg = ctx.callbackQuery?.message;
    const key = msg ? `${ctx.chat.id}:${msg.message_id}` : null;
    const st = key ? pending.get(key) : null;
    if (st && st.userId !== String(ctx.from.id) && !isOwner(ctx.from.id)) {
      return safeAnswer(ctx, 'Ini bukan sesi kamu.');
    }
    if (key) pending.delete(key);
    await safeAnswer(ctx, 'Dibatalkan');
    if (msg) await rich.edit(ctx.chat.id, msg.message_id, { tg: '❌ Dibatalkan.' });
  });

  // Menangkap balasan (reply) untuk pesan instruksi.
  bot.on('message', async (ctx, next) => {
    const replied = ctx.message?.reply_to_message;
    if (!replied) return next();
    const key = `${ctx.chat.id}:${replied.message_id}`;
    const st = pending.get(key);
    if (!st) return next();
    if (st.expires < Date.now()) { pending.delete(key); return next(); }
    if (String(ctx.from.id) !== st.userId) return next();
    if (ctx.message.text && ctx.message.text.startsWith('/')) return next();

    if (st.kind === 'msg') {
      if (!isOwner(ctx.from.id)) return next();
      pending.delete(key);
      await rich.del(ctx.chat.id, st.promptId);
      return runMsg(ctx, st.key, ctx.message.message_id);
    }

    const def = TOOLS[st.key];
    if (!extractInput(def, ctx.message)) {
      const hint = def.input === 'link' ? 'Kirim link yang valid.' : def.input === 'photo' ? 'Kirim berupa foto.' : 'Kirim berupa video.';
      return rich.send(ctx.chat.id, { tg: `⚠️ ${hint} Reply pesan instruksi di atas.`, replyTo: ctx.message.message_id });
    }
    if (busyUsers.has(String(ctx.from.id))) {
      return rich.send(ctx.chat.id, { tg: '⏳ Proses kamu sebelumnya masih berjalan.', replyTo: ctx.message.message_id });
    }
    pending.delete(key);
    await rich.del(ctx.chat.id, st.promptId);
    return runTool(ctx, st.key, { replyTo: ctx.message.message_id });
  });

  return { toolsKeyboard, msgKeyboard };
}

module.exports = { register, TOOLS, MSG };
