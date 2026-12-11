const fs = require('fs');
const path = require('path');
const http = require('http');
const { Telegraf, Markup } = require('telegraf');
const config = require('./config');
const db = require('./lib/db');
const rich = require('./lib/rich');
const github = require('./lib/github');
const flutterforge = require('./lib/flutterforge');

let ff = null;

const getOwners = (...args) => (typeof db.getOwners === 'function' ? db.getOwners(...args) : []);
const isAdditionalOwner = (...args) => (typeof db.isAdditionalOwner === 'function' ? db.isAdditionalOwner(...args) : false);
const addOwner = (...args) => (typeof db.addOwner === 'function' ? db.addOwner(...args) : []);
const removeOwner = (...args) => (typeof db.removeOwner === 'function' ? db.removeOwner(...args) : []);

const DB_DIR = path.join(__dirname, 'database');
const MEDIA_DIR = path.join(__dirname, 'media');
const OWNER_FILE = path.join(DB_DIR, 'owner.json');
const MENU_IMAGE_PATH = config.menuImage || './media/welcome.jpg';
const MENU_IMAGE_IS_REMOTE = /^https?:\/\//i.test(String(MENU_IMAGE_PATH));

function hasMenuImage() { return MENU_IMAGE_IS_REMOTE || fs.existsSync(MENU_IMAGE_PATH); }
function menuPhotoSource() { return MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : { source: MENU_IMAGE_PATH }; }

function ensureRuntimeFiles() {
  if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
  if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
  if (!fs.existsSync(OWNER_FILE)) fs.writeFileSync(OWNER_FILE, JSON.stringify({ users: [] }, null, 2));
}

ensureRuntimeFiles();

const hasBotToken = Boolean(config.botToken && config.botToken !== 'ISI_TOKEN_BOT_KAMU');
if (!hasBotToken) {
  console.warn('[WARN] botToken belum diisi di env BOT_TOKEN — bot Telegram belum aktif, HTTP server tetap berjalan.');
}

const telegrafOpts = config.telegramApiRoot
  ? { telegram: { apiRoot: String(config.telegramApiRoot).replace(/\/+$/, '') } }
  : {};
const bot = new Telegraf(hasBotToken ? config.botToken : '000000000:placeholder_token_for_boot', telegrafOpts);
rich.init(bot.telegram);

function htmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function isPrimaryOwner(userId) {
  return String(userId) === String(config.ownerId);
}

function isOwner(userId) {
  return isPrimaryOwner(userId) || isAdditionalOwner(userId);
}

function mentionUser(ctx) {
  const user = ctx.from || {};
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || 'User';
}

function getDisplayUsername(ctx) {
  const username = ctx.from?.username;
  return username ? `@${username}` : mentionUser(ctx);
}

function trackUser(ctx) {
  try {
    if (!ctx?.from?.id) return 0;
    db.touchUser(ctx.from.id, getDisplayUsername(ctx));
    return Object.keys(db.getAllUsers() || {}).length;
  } catch (_) {
    return 0;
  }
}

function getTotalUserCount() {
  try {
    return Object.keys(db.getAllUsers() || {}).length;
  } catch (_) {
    return 0;
  }
}

function resolveTargetUserId(ctx, args) {
  const fromReply = ctx.message?.reply_to_message?.from?.id;
  if (fromReply) return String(fromReply);
  const fromArgs = args[0];
  if (fromArgs && /^\d+$/.test(fromArgs)) return String(fromArgs);
  return null;
}

// =========================================================
// RGB INLINE BUTTONS (native Telegram styles)
// =========================================================
const RGB_BUTTON_STYLES = ['danger', 'success', 'primary'];
let lastRgbStyle = null;

function nextRgbStyle() {
  const available = RGB_BUTTON_STYLES.filter((style) => style !== lastRgbStyle);
  const style = available[Math.floor(Math.random() * available.length)];
  lastRgbStyle = style;
  return { style };
}

function rgbCallback(label, action, fixedStyle = null) {
  const { style } = fixedStyle ? { style: fixedStyle } : nextRgbStyle();
  return { text: String(label || '').trim(), callback_data: action, style };
}

function rgbUrl(label, url, fixedStyle = null) {
  const { style } = fixedStyle ? { style: fixedStyle } : nextRgbStyle();
  return { text: String(label || '').trim(), url, style };
}

function menuKeyboard(ctx) {
  const rows = [
    [rgbCallback('🔨 Build APK', 'ff_build_menu', 'success'), rgbCallback('🌐 Web to APK', 'ff_web2apk', 'success')],
    [rgbCallback('🌐 Build Web', 'ff_mode_web', 'primary'), rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary')],
    [rgbCallback('📝 Lapor Bug', 'ff_report', 'danger'), rgbCallback('📊 Status Bot', 'ff_infra', 'danger')]
  ];

  if (isOwner(ctx.from.id)) {
    rows.push([rgbCallback('👑 Owner Menu', 'owner_menu', 'primary')]);
  }

  return Markup.inlineKeyboard(rows);
}

function backToMenuKeyboard() {
  return Markup.inlineKeyboard([[rgbCallback('🏠 Menu Utama', 'menu', 'primary')]]);
}

function ownerMenuKeyboard() {
  const maintOn = Boolean(db.getSettings().maintenanceMode);
  return Markup.inlineKeyboard([
    [rgbCallback('⚙️ MultiWorker GitHub', 'ff_gh_menu', 'primary'), rgbCallback('🔔 Notif Channel', 'ff_notif_menu', 'primary')],
    [rgbCallback('👥 List Member', 'ff_user_list_1', 'success'), rgbCallback('👑 List Owner', 'list_owner', 'success')],
    [rgbCallback(`🚦 Maintenance: ${maintOn ? 'ON' : 'OFF'}`, 'ff_maint_toggle', maintOn ? 'danger' : 'success'), rgbCallback('📊 Antrian Build', 'ff_queue', 'primary')],
    [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
  ]);
}

async function safeAnswer(ctx, text, showAlert = false) {
  try {
    await ctx.answerCbQuery(text || 'OK', showAlert ? { show_alert: true } : undefined);
  } catch (_) {}
}

const lastMenuMsgByChat = new Map();

function trackMenuMsg(chatId, msgId) {
  if (chatId && msgId) lastMenuMsgByChat.set(String(chatId), msgId);
}

async function deletePreviousMenuMsg(ctx, options = {}) {
  if (options.keepPrevious || !ctx?.chat?.id) return;
  const chatIdStr = String(ctx.chat.id);
  const cbMsg = ctx.callbackQuery?.message;
  const cbHasDoc = Boolean(cbMsg?.document);
  const cbMsgId = cbHasDoc ? null : (cbMsg?.message_id || null);
  const trackedId = lastMenuMsgByChat.get(chatIdStr) || null;
  const targets = [...new Set([cbMsgId, trackedId].filter(Boolean))];
  for (const mid of targets) {
    await rich.del(ctx.chat.id, mid);
  }
  lastMenuMsgByChat.delete(chatIdStr);
}

async function renderCard(ctx, caption, keyboard, options = {}) {
  const rawStr = String(caption || '');
  const hasExpandable = /<blockquote\b[^>]*expandable/i.test(rawStr);
  const forceTg = Boolean(options.forceTelegramHtml || hasExpandable);
  const isRichBlock = !forceTg && /<(?:h[1-6]|table|p|footer|details|summary|hr)\b/i.test(rawStr);
  const tgCaption = isRichBlock ? rich.toTelegramHtml(rawStr) : rawStr;
  const finalKb = keyboard || backToMenuKeyboard();
  const extra = { parse_mode: 'HTML', ...finalKb };
  const hasPhoto = !options.noPhoto && hasMenuImage();

  // Delete-then-send anti-spam transition (unless explicitly keeping previous)
  await deletePreviousMenuMsg(ctx, options);

  let sent = null;
  if (hasPhoto && options.withBanner && tgCaption.length <= 1000) {
    try {
      sent = await ctx.replyWithPhoto(menuPhotoSource(), { caption: tgCaption, ...extra });
    } catch (error) {
      console.error('[SEND PHOTO ERROR]', error);
    }
  }

  if (!sent && !forceTg) {
    const richImage = !options.noPhoto && MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : '';
    const richPayload = isRichBlock
      ? { richHtml: rawStr, keyboard: finalKb, image: richImage }
      : { tg: rawStr, keyboard: finalKb, image: richImage };
    sent = await rich.trySend(ctx.chat.id, richPayload);
  }

  if (!sent) {
    sent = await (ctx.replyPlain || ctx.reply.bind(ctx))(tgCaption, extra);
  }

  if (sent?.message_id) {
    trackMenuMsg(ctx.chat.id, sent.message_id);
  }
  return sent;
}

// =========================================================
// CORE SCREENS (ALL RICH / BLOCKQUOTE CARDS, ANTI-SPAM DELETE+SEND)
// =========================================================
async function sendMenu(ctx, options = {}) {
  ff?.clearPending(ctx.chat.id, ctx.from.id);
  const totalUsers = trackUser(ctx);
  const username = getDisplayUsername(ctx);
  const acct = db.getUserAccount(ctx.from.id, isOwner(ctx.from.id));
  const maintOn = Boolean(db.getSettings().maintenanceMode);
  const statusLine = maintOn ? '🟡 Maintenance' : '🎉 Gratis';

  const tgHtml =
    `✨ <b>${rich.esc(config.botName || 'FlutterForge Bot')}</b>\n` +
    `<i>Cloud Build Flutter APK, AAB &amp; Web</i>\n\n` +
    `<blockquote>👋 <b>Halo</b>, ${rich.esc(username)}\n` +
    `🎖 <b>Role</b> : ${rich.esc(acct.roleDef.name)}\n` +
    `⚙ <b>Akses</b> : FREE (${totalUsers || getTotalUserCount()} member)\n` +
    `🚦 <b>Status</b> : ${statusLine}</blockquote>\n` +
    `<blockquote expandable>🚀 <b>FITUR UTAMA</b>\n` +
    `• MultiWorker cepat (ARM64 + Gradle Cache)\n` +
    `• Antrian paralel &amp; auto-resume restart\n` +
    `• Build dari ZIP, .dart, URL &amp; Web to APK\n` +
    `• Tools Editor APK, Web Source &amp; Inspector\n` +
    `• Owner : ${rich.esc(config.ownerName || '@tzuyashop')}</blockquote>\n` +
    `<i>Pilih menu di bawah atau kirim file proyek .zip / .dart / URL ✨</i>`;

  return renderCard(ctx, tgHtml, menuKeyboard(ctx), {
    ...options,
    forceTelegramHtml: true,
    withBanner: true
  });
}

async function sendHelp(ctx, options = {}) {
  ff?.clearPending(ctx.chat.id, ctx.from.id);
  const html = '<h2>❓ PANDUAN · FlutterForge Bot</h2><hr/>' +
    '<blockquote>Panduan perintah dan alur penggunaan cloud build Flutter.</blockquote>' +
    rich.table(
      ['Command', 'Fungsi'],
      [
        ['/start · /menu', 'Buka menu utama bot'],
        ['/build', 'Pilih target output & kirim proyek (.zip/.dart/link)'],
        ['/web2apk <url> [nama]', 'Ubah website menjadi APK Android WebView'],
        ['/buildurl <url>', 'Build langsung dari GitHub, GitLab, Bitbucket, Drive, ZIP'],
        ['/inspect', 'Analisis struktur proyek Flutter sebelum build'],
        ['/tools', 'Buka Tools Menu (Editor APK, Web Source, Inspector, Opsi)'],
        ['/infra · /status', 'Pantau infrastruktur server, ping API, CPU, RAM, SSD'],
        ['/queue', 'Pantau status build berjalan & antrian'],
        ['/lapor', 'Kirim laporan bug/kendala langsung ke owner'],
        ['/cancelbuild <id>', 'Batalkan build berdasarkan Build ID'],
        ['/cancel', 'Batalkan sesi input yang sedang aktif']
      ]
    );

  return renderCard(ctx, html, backToMenuKeyboard(), { ...options, noPhoto: true });
}

async function sendOwnerMenu(ctx, options = {}) {
  ff?.clearPending(ctx.chat.id, ctx.from.id);
  if (!isOwner(ctx.from.id)) {
    return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Menu ini khusus owner.</blockquote>', backToMenuKeyboard(), options);
  }

  const snap = ff?.builder?.getQueueSnapshot() || { workers: [], maxConcurrent: 0, maxPerWorker: 10 };
  const maintOn = Boolean(db.getSettings().maintenanceMode);
  const html = '<h2>👑 OWNER MENU · FlutterForge Bot</h2>' +
    rich.table(
      ['Ringkasan Server', 'Status'],
      [
        ['Worker Aktif', `${snap.workers.filter((w) => w.healthy).length}/${snap.workers.length} akun`],
        ['Kapasitas Paralel', `${snap.maxConcurrent} slot (${snap.maxPerWorker}/worker)`],
        ['Maintenance Mode', maintOn ? '🟡 AKTIF (User Baru Ditahan)' : '🟢 NONAKTIF'],
        ['Channel Notifikasi', db.getNotifyChannelId() || 'Belum diset'],
        ['Pengiriman File', 'Langsung ke Telegram User']
      ]
    ) +
    '<br/><blockquote><b>Command Khusus Owner:</b>\n' +
    '<code>/setgithub &lt;token&gt;</code> · <code>/addworker &lt;token&gt;</code>\n' +
    '<code>/delworker &lt;no|user&gt;</code> · <code>/setconcurrency &lt;1-20&gt;</code>\n' +
    '<code>/setchannel &lt;id&gt;</code> · <code>/setuprepo</code>\n' +
    '<code>/maintenance [on|off]</code> · <code>/listusers</code> · <code>/workers</code>\n' +
    '<code>/addowner &lt;id&gt;</code> · <code>/delowner &lt;id&gt;</code></blockquote>';

  return renderCard(ctx, html, ownerMenuKeyboard(), options);
}

async function sendListOwner(ctx, options = {}) {
  ff?.clearPending(ctx.chat.id, ctx.from.id);
  if (!isOwner(ctx.from.id)) {
    return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Menu ini khusus owner.</blockquote>', backToMenuKeyboard(), options);
  }

  const owners = getOwners();
  const rows = [[`#1`, String(config.ownerId), 'Main Owner']].concat(
    owners.map((id, index) => [`#${index + 2}`, String(id), 'Owner Tambahan'])
  );
  const html = '<h2>👑 LIST OWNER</h2>' + rich.table(['No', 'User ID', 'Keterangan'], rows);
  return renderCard(ctx, html, ownerMenuKeyboard(), options);
}

// =========================================================
// ERROR HANDLING & MIDDLEWARE
// =========================================================
bot.catch(async (error, ctx) => {
  console.error('[TELEGRAF ERROR]', error);
  try {
    if (ctx && typeof ctx.reply === 'function') {
      await renderCard(ctx, '<h2>❌ TERJADI ERROR</h2><blockquote>Gagal memproses permintaan. Silakan coba lagi.</blockquote>', backToMenuKeyboard());
    }
  } catch (replyError) {
    console.error('[REPLY ERROR]', replyError);
  }
});

bot.use(async (ctx, next) => {
  const chatType = ctx.chat?.type;

  if (chatType === 'group' || chatType === 'supergroup') {
    try {
      const data = getPrayerDb();
      const groupId = String(ctx.chat.id);
      if (!data.groups.includes(groupId)) {
        data.groups.push(groupId);
        savePrayerDb(data);
      }
    } catch (error) {
      console.error('[PRAYER GROUP REGISTER]', error.message || error);
    }
  }

  if (ctx.chat && typeof ctx.reply === 'function' && !ctx.replyPlain) {
    const plainReply = ctx.reply.bind(ctx);
    ctx.replyPlain = plainReply;
    ctx.reply = async (text, extra = {}) => {
      try {
        const isHtml = extra?.parse_mode === 'HTML';
        const sent = await rich.trySend(ctx.chat.id, {
          tg: isHtml ? text : rich.esc(text),
          keyboard: extra,
          replyTo: extra?.reply_parameters?.message_id || extra?.reply_to_message_id
        });
        if (sent) return sent;
      } catch (_) {}
      return plainReply(text, extra);
    };
  }

  const groupOnly = db.getSettings().groupOnly ?? config.groupOnly;
  if (groupOnly && chatType === 'private' && !isOwner(ctx.from?.id)) {
    if (ctx.callbackQuery) {
      try { await ctx.answerCbQuery('Bot hanya dapat digunakan di grup. PV khusus owner.', { show_alert: true }); } catch (_) {}
    } else if (ctx.message) {
      try { await ctx.reply('⛔ Bot ini hanya dapat digunakan di grup. Private chat khusus owner bot.'); } catch (_) {}
    }
    return;
  }
  return next();
});

bot.on('my_chat_member', async (ctx, next) => {
  const chat = ctx.chat;
  if (chat && (chat.type === 'group' || chat.type === 'supergroup')) {
    try {
      const status = ctx.myChatMember?.new_chat_member?.status;
      if (status && ['member', 'administrator'].includes(status)) {
        const data = getPrayerDb();
        const groupId = String(chat.id);
        if (!data.groups.includes(groupId)) data.groups.push(groupId);
        savePrayerDb(data);
      }
    } catch (error) {
      console.error('[PRAYER GROUP JOIN]', error.message || error);
    }
  }
  return next();
});

ff = flutterforge.register({
  bot,
  rgbCallback,
  isOwner,
  safeAnswer,
  renderCard,
  backToMenuKeyboard,
  ownerMenuKeyboard,
  getDisplayUsername,
  getOwnerIds: () => [...new Set([String(config.ownerId), ...getOwners().map(String)])],
  trackMenuMsg,
  hasMenuImage,
  menuPhotoSource
});

// =========================================================
// CORE COMMANDS & ACTIONS
// =========================================================
bot.start(async (ctx) => {
  try {
    await sendMenu(ctx);
  } catch (error) {
    console.error('[START COMMAND ERROR]', error);
    await ctx.reply('❌ Menu gagal dimuat. Coba lagi dengan /menu');
  }
});

bot.command('menu', async (ctx) => {
  try {
    await sendMenu(ctx);
  } catch (error) {
    console.error('[MENU COMMAND ERROR]', error);
    await ctx.reply('❌ Menu gagal dimuat.');
  }
});

bot.command('help', async (ctx) => {
  try {
    await sendHelp(ctx);
  } catch (error) {
    console.error('[HELP COMMAND ERROR]', error);
    await ctx.reply('❌ Bantuan gagal dimuat.');
  }
});

bot.command('owner', async (ctx) => {
  try {
    await sendOwnerMenu(ctx);
  } catch (error) {
    console.error('[OWNER COMMAND ERROR]', error);
    await ctx.reply('❌ Menu owner gagal dimuat.');
  }
});

bot.command('cancel', async (ctx) => {
  ff?.clearPending(ctx.chat.id, ctx.from.id);
  return renderCard(ctx, '<h2>❌ DIBATALKAN</h2><blockquote>Sesi aktif telah dibatalkan.</blockquote>', backToMenuKeyboard());
});

bot.command('richtest', async (ctx) => {
  if (!isOwner(ctx.from.id)) return ctx.replyPlain ? ctx.replyPlain('❌ Command ini khusus owner.') : null;
  const report = await rich.diagnose(ctx.chat.id, MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : '');
  return (ctx.replyPlain || ctx.reply.bind(ctx))(`🔎 DIAGNOSA RICH MESSAGE\n\n${report}`);
});

bot.command('listowner', async (ctx) => sendListOwner(ctx));

bot.command('addowner', async (ctx) => {
  if (!isPrimaryOwner(ctx.from.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini hanya untuk main owner.</blockquote>');
  const args = (ctx.message.text || '').trim().split(/\s+/).slice(1);
  const userId = resolveTargetUserId(ctx, args);
  if (!userId) return renderCard(ctx, '<h2>ℹ️ FORMAT</h2><blockquote>Gunakan <code>/addowner &lt;user_id&gt;</code> atau reply pesan user target.</blockquote>');
  addOwner(userId);
  return renderCard(ctx, `<h2>✅ OWNER DITAMBAHKAN</h2><blockquote>User <code>${userId}</code> kini menjadi owner tambahan.</blockquote>`, ownerMenuKeyboard());
});

bot.command('delowner', async (ctx) => {
  if (!isPrimaryOwner(ctx.from.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini hanya untuk main owner.</blockquote>');
  const args = (ctx.message.text || '').trim().split(/\s+/).slice(1);
  const userId = resolveTargetUserId(ctx, args);
  if (!userId) return renderCard(ctx, '<h2>ℹ️ FORMAT</h2><blockquote>Gunakan <code>/delowner &lt;user_id&gt;</code> atau reply pesan user target.</blockquote>');
  if (isPrimaryOwner(userId)) return renderCard(ctx, '<h2>⚠️ TIDAK DAPAT DIHAPUS</h2><blockquote>Main owner tidak bisa dihapus.</blockquote>', ownerMenuKeyboard());
  removeOwner(userId);
  return renderCard(ctx, `<h2>✅ OWNER DIHAPUS</h2><blockquote>User <code>${userId}</code> dihapus dari daftar owner tambahan.</blockquote>`, ownerMenuKeyboard());
});

bot.action('menu', async (ctx) => { await safeAnswer(ctx); await sendMenu(ctx, { edit: true }); });
bot.action('help', async (ctx) => { await safeAnswer(ctx); await sendHelp(ctx, { edit: true }); });
bot.action('owner_menu', async (ctx) => {
  if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
  await safeAnswer(ctx);
  return sendOwnerMenu(ctx, { edit: true });
});
bot.action('list_owner', async (ctx) => {
  if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
  await safeAnswer(ctx);
  return sendListOwner(ctx, { edit: true });
});

// =========================================================
// AUTO PERINGATAN WAKTU SHOLAT (Jakarta WIB)
// =========================================================
const PRAYER_DB_FILE = path.join(DB_DIR, 'prayer.json');
const PRAYER_API_URL = 'https://api.aladhan.com/v1/timingsByAddress';
const PRAYER_NAMES = {
  Fajr: 'Subuh',
  Dhuhr: 'Dzuhur',
  Asr: 'Ashar',
  Maghrib: 'Maghrib',
  Isha: 'Isya'
};
let prayerCache = { date: null, timings: null };
let prayerTickRunning = false;

function ensurePrayerDb() {
  if (!fs.existsSync(PRAYER_DB_FILE)) {
    fs.writeFileSync(PRAYER_DB_FILE, JSON.stringify({ sent: {}, groups: [] }, null, 2));
  }
}

function getPrayerDb() {
  ensurePrayerDb();
  const data = readJsonSafe(PRAYER_DB_FILE, { sent: {}, groups: [] });
  if (!data.sent || typeof data.sent !== 'object') data.sent = {};
  if (!Array.isArray(data.groups)) data.groups = [];
  return data;
}

function savePrayerDb(data) {
  fs.writeFileSync(PRAYER_DB_FILE, JSON.stringify(data, null, 2));
}

function jakartaDateParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    hour: map.hour,
    minute: map.minute
  };
}

function normalizePrayerTime(value) {
  const match = String(value || '').match(/^(\d{1,2}:\d{2})/);
  return match ? match[1].padStart(5, '0') : null;
}

async function fetchJakartaPrayerTimes(dateKey) {
  if (prayerCache.date === dateKey && prayerCache.timings) return prayerCache.timings;

  const [year, month, day] = dateKey.split('-');
  const url = `${PRAYER_API_URL}/${day}-${month}-${year}?address=Jakarta%2CIndonesia&method=20&school=0`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    const raw = json?.data?.timings || {};
    const timings = {};
    for (const key of Object.keys(PRAYER_NAMES)) timings[key] = normalizePrayerTime(raw[key]);
    prayerCache = { date: dateKey, timings };
    return timings;
  } finally {
    clearTimeout(timeout);
  }
}

function getPrayerGroupIds() {
  const data = getPrayerDb();
  return [...new Set(data.groups.map((id) => String(id)))];
}

async function sendPrayerReminder(prayerKey, prayerTime, dateKey) {
  const prayerDb = getPrayerDb();
  const sentKey = `${dateKey}:${prayerKey}:${prayerTime}`;
  if (prayerDb.sent[sentKey]) return;

  const groupIds = getPrayerGroupIds();
  if (!groupIds.length) {
    prayerDb.sent[sentKey] = new Date().toISOString();
    savePrayerDb(prayerDb);
    return;
  }

  const label = PRAYER_NAMES[prayerKey] || prayerKey;
  const text = [
    `🕌 <b>PENGINGAT WAKTU SHOLAT ${label.toUpperCase()}</b>`,
    '',
    `Waktu sholat <b>${label}</b> untuk wilayah Jakarta &amp; sekitarnya telah masuk (<b>${prayerTime} WIB</b>).`,
    'Mari tunaikan sholat tepat waktu.'
  ].join('\n');

  for (const groupId of groupIds) {
    try {
      await rich.send(groupId, { tg: text });
    } catch (_) {}
  }

  prayerDb.sent[sentKey] = new Date().toISOString();
  savePrayerDb(prayerDb);
}

async function checkPrayerSchedule() {
  if (prayerTickRunning) return;
  prayerTickRunning = true;
  try {
    const now = jakartaDateParts();
    const timings = await fetchJakartaPrayerTimes(now.date);
    for (const prayerKey of Object.keys(PRAYER_NAMES)) {
      const prayerTime = timings?.[prayerKey];
      if (prayerTime === `${now.hour}:${now.minute}`) {
        await sendPrayerReminder(prayerKey, prayerTime, now.date);
      }
    }
  } catch (error) {
    console.error('[PRAYER SCHEDULE ERROR]', error.message || error);
  } finally {
    prayerTickRunning = false;
  }
}

function startPrayerScheduler() {
  checkPrayerSchedule();
  setInterval(checkPrayerSchedule, 20 * 1000);
  console.log('[PRAYER] Pengingat otomatis Jakarta aktif.');
}

// =========================================================
// HTTP STATUS & HEALTH SERVER (PORT 3000)
// =========================================================
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const botState = {
  running: false,
  username: null,
  error: hasBotToken ? null : 'BOT_TOKEN belum diset di environment'
};

function startHttpServer() {
  const server = http.createServer(async (req, res) => {
    const reqPath = String(req.url || '/').split('?')[0];

    const queueSnap = ff?.builder?.getQueueSnapshot() || { running: [], waiting: [], maxConcurrent: 0, workers: [] };
    const workers = queueSnap.workers || [];

    if (reqPath === '/health' || reqPath === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        name: 'flutterforge-bot',
        version: '5.0.0',
        ownerId: String(config.ownerId),
        botRunning: botState.running,
        tokenConfigured: hasBotToken,
        workers: workers.length,
        healthyWorkers: workers.filter((w) => w.healthy).length,
        username: botState.username,
        error: botState.error,
        maxUploadMb: config.build?.maxUploadMb || 20,
        maxUrlUploadMb: config.build?.maxUrlUploadMb || 2000,
        maxTelegramFileMb: config.build?.maxTelegramFileMb || 49,
        localBotApi: Boolean(config.telegramApiRoot),
        maintenanceMode: Boolean(db.getSettings().maintenanceMode),
        queue: {
          running: queueSnap.running.length,
          waiting: queueSnap.waiting.length,
          maxConcurrent: queueSnap.maxConcurrent
        },
        uptimeSeconds: Math.floor(process.uptime())
      }));
      return;
    }

    const statusBadge = botState.running
      ? `Running (@${botState.username || config.botUsername})`
      : hasBotToken
        ? `Stopped (${botState.error || 'initializing'})`
        : 'Awaiting BOT_TOKEN environment variable';

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FlutterForge Bot</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; color: #111827; line-height: 1.5; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
    .card { border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px 20px; margin-top: 16px; }
  </style>
</head>
<body>
  <h1>FlutterForge Bot</h1>
  <div class="card">
    <p><strong>Telegram Bot Status:</strong> ${statusBadge}</p>
    <p><strong>Owner ID:</strong> <code>${config.ownerId}</code></p>
    <p><strong>MultiWorker Pool:</strong> ${workers.filter((w) => w.healthy).length}/${workers.length} active · ${queueSnap.maxConcurrent} parallel slots</p>
    <p><strong>Build Queue:</strong> ${queueSnap.running.length} running · ${queueSnap.waiting.length} waiting</p>
    <p><strong>Access:</strong> 100% Free &amp; Unlimited (Owner &amp; User)</p>
    <p><strong>Health Endpoint:</strong> <a href="/health">/health</a></p>
    ${hasBotToken ? '' : '<p>Set <code>BOT_TOKEN</code> in environment / Secrets to connect to Telegram.</p>'}
  </div>
</body>
</html>`);
  });

  server.listen(PORT, HOST, () => {
    console.log(`[HTTP] Server listening on http://${HOST}:${PORT}`);
  });
  return server;
}

const httpServer = startHttpServer();

async function launch() {
  const workers = db.getGithubWorkers();
  for (const w of workers) {
    github.verifyToken(w.token)
      .then((user) => {
        db.updateWorkerMeta(w.id, { login: user.login, repo: w.repo, healthy: true });
        console.log(`[GITHUB WORKER #${w.index}] Ready: @${user.login}`);
        ff?.builder?.recoverInterruptedBuilds().catch(() => {});
      })
      .catch((err) => {
        db.updateWorkerMeta(w.id, { healthy: false });
        console.warn(`[GITHUB WORKER #${w.index} WARN]`, err?.message || err);
      });
  }

  if (!hasBotToken) return;
  try {
    const me = await bot.telegram.getMe();
    botState.username = me.username;
    console.log('[DB CHECK]', {
      ownerId: config.ownerId,
      roles: Object.keys(config.roles),
      totalUsers: getTotalUserCount(),
      workers: workers.length
    });
    console.log(`[STARTED] @${me.username} is running`);
    await bot.launch({}, () => {
      botState.running = true;
      botState.error = null;
      startPrayerScheduler();
    });
  } catch (error) {
    botState.running = false;
    botState.error = String(error?.message || error);
    console.error('[BOOT ERROR]', error);
  }
}

launch();

function shutdown(signal) {
  if (botState.running) {
    try { bot.stop(signal); } catch (_) {}
  }
  httpServer.close(() => process.exit(0));
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
