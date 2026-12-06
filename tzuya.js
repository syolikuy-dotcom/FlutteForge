const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { Telegraf, Markup } = require('telegraf');
const config = require('./config');
const db = require('./lib/db');
const rich = require('./lib/rich');
const features = require('./lib/features');
const v4 = require('./lib/v4');
const pool = require('./lib/servers');

const getResellers = (...args) => (typeof db.getResellers === 'function' ? db.getResellers(...args) : []);
const isReseller = (...args) => (typeof db.isReseller === 'function' ? db.isReseller(...args) : false);
const addReseller = (...args) => (typeof db.addReseller === 'function' ? db.addReseller(...args) : []);
const removeReseller = (...args) => (typeof db.removeReseller === 'function' ? db.removeReseller(...args) : []);
const getAllSellers = (...args) => (typeof db.getAllSellers === 'function' ? db.getAllSellers(...args) : {});
const getSeller = (...args) => (typeof db.getSeller === 'function' ? db.getSeller(...args) : null);
const isSeller = (...args) => (typeof db.isSeller === 'function' ? db.isSeller(...args) : false);
const addSeller = (...args) => (typeof db.addSeller === 'function' ? db.addSeller(...args) : null);
const removeSeller = (...args) => (typeof db.removeSeller === 'function' ? db.removeSeller(...args) : false);
const getOwners = (...args) => (typeof db.getOwners === 'function' ? db.getOwners(...args) : []);
const isAdditionalOwner = (...args) => (typeof db.isAdditionalOwner === 'function' ? db.isAdditionalOwner(...args) : false);
const addOwner = (...args) => (typeof db.addOwner === 'function' ? db.addOwner(...args) : []);

const DB_DIR = path.join(__dirname, 'database');
const MEDIA_DIR = path.join(__dirname, 'media');
const SELLER_FILE = path.join(DB_DIR, 'seller.json');
const OWNER_FILE = path.join(DB_DIR, 'owner.json');
const RESELLER_FILE = path.join(DB_DIR, 'reseller.json');
const LIMIT_FILE = path.join(DB_DIR, 'limit.json');
const MENU_IMAGE_PATH = config.menuImage || './media/welcome.jpg';
const MENU_IMAGE_IS_REMOTE = /^https?:\/\//i.test(String(MENU_IMAGE_PATH));
function hasMenuImage() { return MENU_IMAGE_IS_REMOTE || fs.existsSync(MENU_IMAGE_PATH); }
function menuPhotoSource() { return MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : { source: MENU_IMAGE_PATH }; }

const pendingPanel = new Map();
let serverStatusCache = { ts: 0, data: null };

const PANEL_PLANS = {
  '1gb': { key: '1gb', name: '1GB', memory: 1024, disk: 1024, cpu: 40 },
  '2gb': { key: '2gb', name: '2GB', memory: 2048, disk: 2048, cpu: 50 },
  '3gb': { key: '3gb', name: '3GB', memory: 3072, disk: 3072, cpu: 60 },
  '4gb': { key: '4gb', name: '4GB', memory: 4096, disk: 4096, cpu: 70 },
  '5gb': { key: '5gb', name: '5GB', memory: 5120, disk: 5120, cpu: 80 },
  '6gb': { key: '6gb', name: '6GB', memory: 6144, disk: 6144, cpu: 90 },
  '7gb': { key: '7gb', name: '7GB', memory: 7168, disk: 7168, cpu: 100 },
  '8gb': { key: '8gb', name: '8GB', memory: 8192, disk: 8192, cpu: 110 },
  '9gb': { key: '9gb', name: '9GB', memory: 9216, disk: 9216, cpu: 120 },
  '10gb': { key: '10gb', name: '10GB', memory: 10240, disk: 10240, cpu: 130 },
  '11gb': { key: '11gb', name: '11GB', memory: 11264, disk: 11264, cpu: 140 },
  '12gb': { key: '12gb', name: '12GB', memory: 12288, disk: 12288, cpu: 150 },
  '13gb': { key: '13gb', name: '13GB', memory: 13312, disk: 13312, cpu: 160 },
  '14gb': { key: '14gb', name: '14GB', memory: 14336, disk: 14336, cpu: 170 },
  '15gb': { key: '15gb', name: '15GB', memory: 15360, disk: 15360, cpu: 180 },
  '16gb': { key: '16gb', name: '16GB', memory: 16384, disk: 16384, cpu: 190 },
  '17gb': { key: '17gb', name: '17GB', memory: 17408, disk: 17408, cpu: 200 },
  '18gb': { key: '18gb', name: '18GB', memory: 18432, disk: 18432, cpu: 210 },
  '19gb': { key: '19gb', name: '19GB', memory: 19456, disk: 19456, cpu: 220 },
  '20gb': { key: '20gb', name: '20GB', memory: 20480, disk: 20480, cpu: 230 },
  unli: { key: 'unli', name: 'UNLI', memory: 0, disk: 0, cpu: 0 }
};

function ensureRuntimeFiles() {
  if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
  if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
  if (!fs.existsSync(RESELLER_FILE)) fs.writeFileSync(RESELLER_FILE, JSON.stringify({ users: [] }, null, 2));
  if (!fs.existsSync(SELLER_FILE)) fs.writeFileSync(SELLER_FILE, JSON.stringify({ users: {} }, null, 2));
  if (!fs.existsSync(OWNER_FILE)) fs.writeFileSync(OWNER_FILE, JSON.stringify({ users: [] }, null, 2));
}

ensureRuntimeFiles();

if (!config.botToken || config.botToken === 'ISI_TOKEN_BOT_KAMU') {
  console.error('[ERROR] botToken belum diisi di config.js');
  process.exit(1);
}

const bot = new Telegraf(config.botToken);
rich.init(bot.telegram);

function htmlEscape(value) {
  return String(value ?? '');
}

function cleanDomain(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function isPrimaryOwner(userId) {
  return String(userId) === String(config.ownerId);
}

function isOwner(userId) {
  return isPrimaryOwner(userId) || isAdditionalOwner(userId);
}

function getOwnerDisplay() {
  return config.ownerName || config.ownerId || '-';
}

function mentionUser(ctx) {
  const user = ctx.from || {};
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || 'User';
}

function getDisplayUsername(ctx) {
  const username = ctx.from?.username;
  return username ? `@${username}` : mentionUser(ctx);
}

function sanitizeUsername(input) {
  return String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 16);
}

function appendUsernameSuffix(base, index) {
  const suffix = String(index || '');
  const trimmedBase = String(base || 'user').slice(0, Math.max(3, 16 - suffix.length));
  return `${trimmedBase}${suffix}`;
}

function randomPassword(length = 10) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#';
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

function randomSuffix(length = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

function buildUniqueExternalId(prefix, username) {
  return `${prefix}-${String(username || 'user').slice(0, 12)}-${Date.now()}-${randomSuffix(4)}`;
}

function formatBytesToGB(bytes) {
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
}

function formatKbToGB(kb) {
  return `${(Number(kb) / 1024 / 1024).toFixed(1)}GB`;
}

function progressBar(percent, length = 10) {
  const safe = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((safe / 100) * length);
  return `${'■'.repeat(filled)}${'□'.repeat(Math.max(0, length - filled))}`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const parts = [];
  if (days) parts.push(`${days} Days`);
  if (hours) parts.push(`${hours} Hours`);
  if (!days && !hours) parts.push(`${minutes} Minutes`);
  return parts.join(', ');
}

function formatDateId(dateValue) {
  try {
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: config.timezone || 'Asia/Jakarta'
    }).format(new Date(dateValue));
  } catch (_) {
    return String(dateValue || '-');
  }
}

function readPrettyOsName() {
  try {
    const content = fs.readFileSync('/etc/os-release', 'utf8');
    const match = content.match(/^PRETTY_NAME="?(.+?)"?$/m);
    if (match?.[1]) return match[1];
  } catch (_) {}
  return `${os.type()} ${os.release()}`;
}

function readCpuModel() {
  try {
    const model = os.cpus()?.[0]?.model || 'Unknown CPU';
    return String(model).replace(/\s+/g, ' ').trim();
  } catch (_) {
    return 'Unknown CPU';
  }
}

function readDatacenterLabel() {
  const value = config.datacenter || process.env.P_SERVER_LOCATION || process.env.SERVER_LOCATION || os.hostname();
  return String(value || '-').trim();
}

function readDiskUsage() {
  try {
    const output = execFileSync('df', ['-k', '/'], { encoding: 'utf8' }).trim().split('\n');
    const row = output[1]?.trim().split(/\s+/) || [];
    const totalKb = Number(row[1] || 0);
    const usedKb = Number(row[2] || 0);
    const usedPercent = totalKb > 0 ? Math.round((usedKb / totalKb) * 100) : 0;
    return { usedKb, totalKb, usedPercent };
  } catch (_) {
    return { usedKb: 0, totalKb: 0, usedPercent: 0 };
  }
}

function readCpuTimes() {
  const stat = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = stat[3] + stat[4];
  const total = stat.reduce((sum, value) => sum + value, 0);
  return { idle, total };
}

async function sampleCpuUsage() {
  try {
    const start = readCpuTimes();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const end = readCpuTimes();
    const idle = end.idle - start.idle;
    const total = end.total - start.total;
    const usage = total > 0 ? Math.round((1 - idle / total) * 100) : 0;
    return Math.max(0, Math.min(100, usage));
  } catch (_) {
    return Math.min(100, Math.round((os.loadavg()[0] / Math.max(1, os.cpus().length)) * 100));
  }
}

async function pingTarget() {
  const target = cleanDomain(pool.current().domain);
  if (!target) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const start = Date.now();

  try {
    const response = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal
    });
    clearTimeout(timeout);
    return { ok: response.status > 0, ms: Date.now() - start };
  } catch (_) {
    clearTimeout(timeout);
    return null;
  }
}


function trackUser(userId) {
  try {
    const db = readJsonSafe(LIMIT_FILE, { users: {} });
    if (!db.users || typeof db.users !== 'object') db.users = {};
    const id = String(userId);
    if (!db.users[id]) {
      db.users[id] = {
        limit: Number(config.defaultLimit || 50),
        used: 0,
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(LIMIT_FILE, JSON.stringify(db, null, 2));
    }
    return Object.keys(db.users).length;
  } catch (_) {
    return 0;
  }
}

function getTotalUserCount() {
  try {
    const db = readJsonSafe(LIMIT_FILE, { users: {} });
    return db.users && typeof db.users === 'object' ? Object.keys(db.users).length : 0;
  } catch (_) {
    return 0;
  }
}

async function getPanelServerCount() {
  try {
    const response = await pteroRequest('/api/application/servers?per_page=1&page=1');
    const total = Number(response?.meta?.pagination?.total ?? response?.meta?.pagination?.count);
    return Number.isFinite(total) ? total : 0;
  } catch (error) {
    console.error('[PANEL SERVER COUNT ERROR]', error.message || error);
    return null;
  }
}

async function getServerStatus() {
  const now = Date.now();
  if (serverStatusCache.data && now - serverStatusCache.ts < 15000) {
    return serverStatusCache.data;
  }

  const osName = readPrettyOsName();
  const cpuModel = readCpuModel();
  const datacenterText = readDatacenterLabel();
  const uptimeText = formatDuration(os.uptime());
  const ramTotal = os.totalmem();
  const ramUsed = ramTotal - os.freemem();
  const ramPercent = ramTotal > 0 ? Math.round((ramUsed / ramTotal) * 100) : 0;
  const disk = readDiskUsage();
  const cpuPercent = await sampleCpuUsage();
  const ping = await pingTarget();
  const panelServerCount = await getPanelServerCount();

  let statusLine = 'Online & Stable';
  if (!ping) statusLine = 'Online';
  else if (cpuPercent >= 85 || ramPercent >= 90 || disk.usedPercent >= 95) statusLine = 'High Load';
  else if (ping.ms >= 250) statusLine = 'Online';

  const data = {
    statusLine,
    osName,
    cpuModel,
    datacenterText,
    uptimeText,
    pingText: ping ? `${ping.ms}ms` : 'N/A',
    cpuPercent,
    cpuBar: progressBar(cpuPercent),
    ramUsedText: formatBytesToGB(ramUsed),
    ramTotalText: formatBytesToGB(ramTotal),
    ramPercent,
    ramBar: progressBar(ramPercent),
    diskUsedText: formatKbToGB(disk.usedKb),
    diskTotalText: formatKbToGB(disk.totalKb),
    diskPercent: disk.usedPercent,
    diskBar: progressBar(disk.usedPercent),
    totalUserCount: getTotalUserCount(),
    totalServerCount: panelServerCount
  };

  serverStatusCache = { ts: now, data };
  return data;
}

function getUserStatusLabel(userId) {
  if (isOwner(userId) || hasSellerAccess(userId) || isReseller(userId)) {
    return 'Verified ✅';
  }
  return 'Not Verified ❌';
}

function formatRemainingTime(dateValue) {
  const diff = new Date(dateValue).getTime() - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return '0 Menit';

  const totalMinutes = Math.floor(diff / (60 * 1000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days > 0) parts.push(`${days} Hari`);
  if (hours > 0) parts.push(`${hours} Jam`);
  if (minutes > 0 || !parts.length) parts.push(`${minutes} Menit`);
  return parts.join(', ');
}

function getSellerStateLabel(userId) {
  return hasSellerAccess(userId) ? 'Aktif ✅' : 'Tidak Aktif ❌';
}

function sellerInfoLine(userId) {
  const data = getSellerRecord(userId);
  if (!data) return 'Tidak Aktif ❌';
  if (!data.expiresAt) return 'Aktif ✅';
  return `Aktif ✅ • ${formatRemainingTime(data.expiresAt)} lagi`;
}

function getSellerDetail(userId) {
  const seller = getSellerRecord(userId);
  if (!seller) {
    return {
      active: false,
      statusText: 'Tidak Aktif ❌',
      verifiedText: getUserStatusLabel(userId),
      expiresText: '-',
      remainingText: '-',
      raw: null
    };
  }

  const expiresText = seller.expiresAt ? formatDateId(seller.expiresAt) : 'Aktif';
  const remainingText = seller.expiresAt ? formatRemainingTime(seller.expiresAt) : 'Aktif';
  return {
    active: true,
    statusText: getSellerStateLabel(userId),
    verifiedText: getUserStatusLabel(userId),
    expiresText,
    remainingText,
    raw: seller
  };
}

function parseCompactStatus(statusLine) {
  const value = String(statusLine || '').toLowerCase();
  if (value.includes('high load')) return 'High Load';
  if (value.includes('online')) return 'Online';
  return 'Online';
}

function clearPendingPanel(userId) {
  pendingPanel.delete(String(userId));
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function getSellerRecord(userId) {
  const id = String(userId);
  const fromDb = getSeller(id);
  if (fromDb) return fromDb;

  const raw = readJsonSafe(SELLER_FILE, { users: {} });
  const users = raw && typeof raw.users === 'object' && raw.users ? raw.users : {};
  if (users[id]) return users[id];
  if (isReseller(id)) {
    return { userId: id, days: 0, addedBy: null, addedAt: null, expiresAt: null, fallback: true };
  }
  return null;
}

function forceAddSellerRecord(userId, days, addedBy) {
  const id = String(userId);
  const safeDays = Math.max(1, Number(days) || 30);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + safeDays * 24 * 60 * 60 * 1000);
  const raw = readJsonSafe(SELLER_FILE, { users: {} });
  const users = raw && typeof raw.users === 'object' && raw.users ? raw.users : {};

  users[id] = {
    userId: id,
    days: safeDays,
    addedBy: addedBy ? String(addedBy) : null,
    addedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString()
  };

  fs.writeFileSync(SELLER_FILE, JSON.stringify({ users }, null, 2));
  return users[id];
}

function activateSeller(targetId, days, addedBy) {
  const created = addSeller(targetId, days, addedBy);
  const verified = getSellerRecord(targetId);
  if (verified) return verified;
  return forceAddSellerRecord(targetId, days, addedBy);
}

function hasSellerAccess(userId) {
  return Boolean(getSellerRecord(userId) || isReseller(userId));
}

function parseDurationDays(raw) {
  const value = String(raw || '').trim().toUpperCase();
  const match = value.match(/^(\d+)(H|D|DAY|DAYS|HARI)?$/);
  if (!match) return null;
  const days = Number(match[1]);
  return days > 0 ? days : null;
}

function parseAddSellerCommand(ctx, args) {
  const tokens = Array.isArray(args) ? args.filter(Boolean) : [];
  const replyTarget = ctx.message?.reply_to_message?.from?.id ? String(ctx.message.reply_to_message.from.id) : null;
  let targetId = replyTarget;
  let days = 30;

  if (replyTarget) {
    if (tokens[0]) {
      const parsed = parseDurationDays(tokens[0]);
      if (parsed) days = parsed;
      else if (!targetId && /^\d+$/.test(tokens[0])) targetId = String(tokens[0]);
    }
    if (!targetId && tokens[1] && /^\d+$/.test(tokens[1])) targetId = String(tokens[1]);
    return { targetId, days };
  }

  if (tokens.length >= 2) {
    const firstAsDays = parseDurationDays(tokens[0]);
    const secondAsDays = parseDurationDays(tokens[1]);

    if (/^\d+$/.test(tokens[0]) && secondAsDays) {
      targetId = String(tokens[0]);
      days = secondAsDays;
      return { targetId, days };
    }

    if (firstAsDays && /^\d+$/.test(tokens[1])) {
      targetId = String(tokens[1]);
      days = firstAsDays;
      return { targetId, days };
    }
  }

  if (tokens[0]) {
    if (/^\d+$/.test(tokens[0])) targetId = String(tokens[0]);
    else {
      const parsed = parseDurationDays(tokens[0]);
      if (parsed) days = parsed;
    }
  }

  return { targetId, days };
}


function resolveTargetUserId(ctx, args) {
  const fromReply = ctx.message?.reply_to_message?.from?.id;
  if (fromReply) return String(fromReply);
  const fromArgs = args[0];
  if (fromArgs && /^\d+$/.test(fromArgs)) return String(fromArgs);
  return null;
}


// Telegram inline buttons support three native background styles.
// Pick them randomly so the grid looks varied instead of repeating a fixed pattern.
const RGB_BUTTON_STYLES = ['danger', 'success', 'primary'];
let lastRgbStyle = null;

function nextRgbStyle() {
  const available = RGB_BUTTON_STYLES.filter((style) => style !== lastRgbStyle);
  const style = available[Math.floor(Math.random() * available.length)];
  lastRgbStyle = style;
  return { style };
}

function toBoldSans(value) {
  const normal = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bold = '𝗔𝗕𝗖𝗗𝗘𝗙𝗚𝗛𝗜𝗝𝗞𝗟𝗠𝗡𝗢𝗣𝗤𝗥𝗦𝗧𝗨𝗩𝗪𝗫𝗬𝗭𝗮𝗯𝗰𝗱𝗲𝗳𝗴𝗵𝗶𝗷𝗸𝗹𝗺𝗻𝗼𝗽𝗾𝗿𝘀𝘁𝘂𝘃𝘄𝘅𝘆𝘇𝟬𝟭𝟮𝟯𝟰𝟱𝟲𝟳𝟴𝟵';
  const map = Object.fromEntries(Array.from(normal).map((char, index) => [char, Array.from(bold)[index]]));
  return Array.from(String(value)).map((char) => map[char] || char).join('');
}

function rgbCallback(label, action) {
  const { style } = nextRgbStyle();
  return { text: toBoldSans(String(label).toLocaleUpperCase('id-ID')), callback_data: action, style };
}

function rgbUrl(label, url) {
  const { style } = nextRgbStyle();
  return { text: toBoldSans(String(label).toLocaleUpperCase('id-ID')), url, style };
}

function menuKeyboard(ctx) {
  const rows = [
    [rgbCallback('🆕 Create Panel', 'panel_menu'), rgbCallback('👤 Profile', 'profile')],
    [rgbCallback('🏓 Ping', 'ping'), rgbCallback('🤝 Status Seller', 'seller_status')]
  ];

  rows.push([rgbCallback('🧰 Tools', 'tools_menu'), rgbCallback('💳 Payment', 'v4_payment')]);
  if (isOwner(ctx.from.id)) {
    rows.push([rgbCallback('👑 Owner Menu', 'owner_menu')]);
  } else {
    rows.push([rgbCallback('❓ Bantuan', 'help')]);
  }
  rows.push([rgbUrl('📢 CH OWNER', 'https://t.me/offctzuya')]);

  return Markup.inlineKeyboard(rows);
}

function backToMenuKeyboard() {
  return Markup.inlineKeyboard([[rgbCallback('⬅️ Kembali ke Menu', 'menu')]]);
}

function panelPlanKeyboard(serverIndex = 1) {
  const btn = (label, key) => rgbCallback(label, `plan_${key}_s${serverIndex}`);
  const keys = Object.keys(PANEL_PLANS);
  const rows = [];
  for (let i = 0; i < keys.length; i += 3) {
    rows.push(keys.slice(i, i + 3).map((key) => btn(PANEL_PLANS[key].name, key)));
  }
  rows.push([rgbCallback('⬅️ Pilih Server', 'panel_menu')]);
  return Markup.inlineKeyboard(rows);
}

function panelWaitingKeyboard() {
  return Markup.inlineKeyboard([
    [rgbCallback('❌ Batal', 'cancel_panel')],
    [rgbCallback('⬅️ Pilih Server', 'panel_menu')]
  ]);
}

function adminWaitingKeyboard() {
  return Markup.inlineKeyboard([
    [rgbCallback('❌ Batal', 'cancel_panel')],
    [rgbCallback('⬅️ Owner Menu', 'owner_menu')]
  ]);
}


function ownerMenuKeyboard() {
  return Markup.inlineKeyboard([
    [rgbCallback('📋 List Seller', 'list_seller'), rgbCallback('👑 List Owner', 'list_owner')],
    [rgbCallback('🛡️ Adm Panel', 'admin_panel'), rgbCallback('💬 Msg', 'msg_menu')],
    [rgbCallback('🖥️ List Server', 'list_servers_1'), rgbCallback('🗑️ Del Panel', 'del_panel_help')],
    [rgbCallback('🖥️ Server ON/OFF', 'list_cadp')],
    [rgbCallback('👥 GRUP MNU', 'v4_group_menu')],
    [rgbCallback('⬅️ Menu', 'menu')]
  ]);
}


async function safeAnswer(ctx, text) {
  try {
    await ctx.answerCbQuery(text || 'OK');
  } catch (_) {}
}

function getTrackedMessageId(ctx, sentMessage = null) {
  return sentMessage?.message_id || ctx.callbackQuery?.message?.message_id || ctx.message?.message_id || null;
}

function getTrackedChatId(ctx, sentMessage = null) {
  return String(sentMessage?.chat?.id || ctx.callbackQuery?.message?.chat?.id || ctx.chat?.id || '');
}

async function editTrackedMessage(state, caption, keyboard = backToMenuKeyboard()) {
  if (!state?.messageId || !state?.chatId) return false;
  if (await rich.tryEdit(Number(state.chatId), Number(state.messageId), { tg: caption, keyboard: keyboard || backToMenuKeyboard() })) return true;
  caption = asTelegramBlockquote(caption);
  const extra = { parse_mode: 'HTML', ...(keyboard || backToMenuKeyboard()) };
  try {
    if (hasMenuImage()) {
      await bot.telegram.editMessageCaption(Number(state.chatId), Number(state.messageId), undefined, caption, extra);
    } else {
      await bot.telegram.editMessageText(Number(state.chatId), Number(state.messageId), undefined, caption, extra);
    }
    return true;
  } catch (error) {
    const message = String(error?.message || '');
    if (!message.includes('message is not modified')) {
      console.error('[EDIT TRACKED MESSAGE ERROR]', error);
    }
    return message.includes('message is not modified');
  }
}

async function tryDeleteUserInput(ctx) {
  try {
    if (ctx.message?.message_id) await ctx.deleteMessage(ctx.message.message_id);
  } catch (_) {}
}

function resultActionKeyboard(loginUrl, username, password) {
  const rows = [
    [rgbUrl('🔗 Login Panel', loginUrl || cleanDomain(pool.current().domain) || 'https://example.com')],
    [rgbCallback('📋 Copy Username', `copy_user:${String(username || '-').slice(0, 32)}`)]
  ];

  if (password && password !== 'Password lama / existing user') {
    rows.push([rgbCallback('🔑 Copy Password', `copy_pass:${String(password).slice(0, 32)}`)]);
  } else {
    rows.push([rgbCallback('🔑 Info Password', 'copy_pass_existing')]);
  }

  rows.push([rgbCallback('⬅️ Kembali ke Menu', 'menu')]);
  return Markup.inlineKeyboard(rows);
}

function asTelegramBlockquote(caption) {
  // Jadikan seluruh isi pesan sebagai kutipan Telegram, tanpa nested blockquote.
  const body = String(caption ?? '').replace(/<\/?blockquote\b[^>]*>/gi, '').trim();
  return `<blockquote>${body}</blockquote>`;
}

async function renderCard(ctx, caption, keyboard, options = {}) {
  const extra = { parse_mode: 'HTML', ...(keyboard || backToMenuKeyboard()) };
  const preferEdit = Boolean(options.edit && ctx.callbackQuery?.message);
  const hasPhoto = hasMenuImage();
  const richImage = MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : '';

  // v3: semua kartu memakai Rich Message; HTML biasa hanya sebagai cadangan.
  if (preferEdit && ctx.callbackQuery.message.message_id) {
    if (await rich.tryEdit(ctx.chat.id, ctx.callbackQuery.message.message_id, { tg: caption, keyboard, image: richImage })) return null;
  } else {
    const sentRich = await rich.trySend(ctx.chat.id, { tg: caption, keyboard, image: richImage });
    if (sentRich) return sentRich;
  }

  if (preferEdit) {
    try {
      if (hasPhoto && ctx.callbackQuery?.message?.photo) {
        return await ctx.editMessageCaption(caption, extra);
      }
      return await ctx.editMessageText(caption, extra);
    } catch (error) {
      const message = String(error?.message || '');
      if (!message.includes('message is not modified')) {
        console.error('[EDIT MESSAGE ERROR]', error);
      }
      if (message.includes('message is not modified')) return null;
    }
  }

  if (hasPhoto) {
    try {
      return await ctx.replyWithPhoto(menuPhotoSource(), { caption, ...extra });
    } catch (error) {
      console.error('[SEND PHOTO ERROR]', error);
    }
  }

  return (ctx.replyPlain || ctx.reply.bind(ctx))(caption, extra);
}

async function sendDirectCard(chatId, caption, keyboard = backToMenuKeyboard()) {
  const sentRich = await rich.trySend(chatId, { tg: caption, keyboard: keyboard || backToMenuKeyboard(), image: MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : '' });
  if (sentRich) return sentRich;
  caption = asTelegramBlockquote(caption);
  const extra = { parse_mode: 'HTML', ...(keyboard || backToMenuKeyboard()) };
  if (hasMenuImage()) {
    return bot.telegram.sendPhoto(chatId, menuPhotoSource(), { caption, ...extra });
  }
  return bot.telegram.sendMessage(chatId, caption, extra);
}


function richEscape(value) {
  return String(value ?? '-').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function buildRichInfoTable(rows) {
  return '<table border="1" cellpadding="7" cellspacing="0" width="100%">' +
    '<tr><th>Informasi</th><th>Detail</th></tr>' +
    rows.map(([label, value]) => `<tr><td>${richEscape(label)}</td><td>${richEscape(value)}</td></tr>`).join('') +
    '</table>';
}

async function sendRichMenuCard(ctx, stats, totalServers, options = {}) {
  const username = getDisplayUsername(ctx);
  const botUser = ctx.botInfo?.username || config.botUsername || '-';
  const statuses = await pool.statusAll();
  const caption = [
    '✦ <b>C PANEL VVIP TZU</b> ✦',
    '',
    '<b>🚀 WELCOME TO C PANEL VVIP TZU</b>',
    '',
    '<b>💻 SPESIFIKASI SYSTEM VPS</b>',
    `<blockquote>RAM Total : ${htmlEscape(stats.ramTotalText || '-')}\nRAM Terpakai : ${htmlEscape(stats.ramUsedText || '-')}\nTotal Disk : ${htmlEscape(stats.diskTotalText || '-')}\nTotal CPU : ${htmlEscape(`${stats.cpuPercent ?? 0}%`)}\nRuntime Bot : ${htmlEscape(formatDuration(process.uptime()))}\nUsername Bot : @${htmlEscape(botUser)}\nOwner : ${htmlEscape(config.ownerName || '@tzuyashop')}\nPengguna : ${htmlEscape(username)} (${htmlEscape(ctx.from.id)})\nTotal User : ${htmlEscape(stats.totalUserCount ?? getTotalUserCount())}\nTotal Server : ${htmlEscape(totalServers)}</blockquote>`,
    '',
    '<b>🖥 STATUS SERVER PANEL</b>',
    `<blockquote>${statuses.map((s) => `${s.name} : ${s.on ? '✅ ON' : '❌ OFF'}`).join('\n')}</blockquote>`,
    '',
    '━━━━━━━━━━━━━━━━━━━━',
    '',
    '<b>📦 MENU UTAMA</b>',
    '<blockquote>Create Panel bisa memilih SERVER 1 sampai SERVER 5. Server bertanda ✅ ON siap dipakai.</blockquote>'
  ].join('\n');
  return renderCard(ctx, caption, menuKeyboard(ctx), options);
}

async function sendMenu(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  trackUser(ctx.from.id);

  let stats;
  try {
    stats = await getServerStatus();
  } catch (error) {
    console.error('[MENU STATUS ERROR]', error);
    stats = {
      statusLine: 'Online',
      pingText: 'N/A',
      cpuModel: readCpuModel(),
      datacenterText: readDatacenterLabel(),
      cpuPercent: 0,
      ramUsedText: '0.0GB',
      ramTotalText: formatBytesToGB(os.totalmem()),
      diskUsedText: '0.0GB',
      diskTotalText: '0.0GB',
      totalUserCount: getTotalUserCount(),
      totalServerCount: null
    };
  }

  const totalServers = stats.totalServerCount === null || stats.totalServerCount === undefined
    ? 'N/A'
    : String(stats.totalServerCount);


  try {
    return await sendRichMenuCard(ctx, stats, totalServers, options);
  } catch (error) {
    console.error('[RICH MENU API ERROR]', error.message);
    const fallbackCaption = [
      '✦ <b>C PANEL VVIP TZU</b> ✦',
      '<b>🚀 WELCOME TO C PANEL VVIP TZU</b>',
      '',
      '👤 <b>PROFIL AKUN</b>',
      `<blockquote>Username: ${htmlEscape(getDisplayUsername(ctx))}\nID User: ${htmlEscape(ctx.from.id)}\nStatus: ${htmlEscape(getUserStatusLabel(ctx.from.id))}\nSeller: ${htmlEscape(getSellerStateLabel(ctx.from.id))}\nOwner: ${htmlEscape(config.ownerName || '@tzuyashop')}</blockquote>`,
      '',
      '📊 <b>STATUS SERVER</b>',
      `<blockquote>Speed: ${htmlEscape(stats.pingText || 'N/A')}\nCPU: ${htmlEscape(stats.cpuModel || '-')}\nDatacenter: ${htmlEscape(stats.datacenterText || '-')}\nCPU Load: ${htmlEscape(`${stats.cpuPercent}%`)}\nTotal RAM: ${htmlEscape(stats.ramTotalText || '-')}\nRAM Used: ${htmlEscape(stats.ramUsedText || '-')}\nTotal Disk: ${htmlEscape(stats.diskTotalText || '-')}\nDisk Used: ${htmlEscape(stats.diskUsedText || '-')}\nTotal User: ${htmlEscape(stats.totalUserCount ?? getTotalUserCount())}\nTotal Server: ${htmlEscape(totalServers)}</blockquote>`,
      '',
      '<blockquote>🔹 Sistem panel otomatis · informasi diperbarui saat menu dibuka</blockquote>'
    ].join('\n');
    return renderCard(ctx, fallbackCaption, menuKeyboard(ctx), options);
  }
}

async function sendProfile(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  const seller = getSellerRecord(ctx.from.id);
  const caption = [
    '👤 𝗣𝗥𝗢𝗙𝗜𝗟 𝗔𝗞𝗨𝗡',
    '',
    '<blockquote>Data akun kamu saat ini.</blockquote>',
    '',
    `👤 Username : ${htmlEscape(getDisplayUsername(ctx))}`,
    `🆔 ID User  : <code>${htmlEscape(ctx.from.id)}</code>`,
    `🛡️ Status   : ${htmlEscape(getUserStatusLabel(ctx.from.id))}`,
    `🛒 Seller   : ${htmlEscape(seller ? sellerInfoLine(ctx.from.id) : 'Tidak Aktif ❌')}`,
    `👑 Owner    : ${htmlEscape('@tzuyashop')}`
  ].join('\n');

  return renderCard(ctx, caption, backToMenuKeyboard(), options);
}

async function sendLimit(ctx, options = {}) {
  return renderCard(ctx, '⚡ Fitur limit sudah tidak dipakai di bot ini.', backToMenuKeyboard(), options);
}

async function sendPing(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  const startTelegram = Date.now();
  await bot.telegram.getMe();
  const telegramMs = Date.now() - startTelegram;
  const target = await pingTarget();
  const stats = await getServerStatus();
  const caption = [
    '🏓 𝗥𝗘𝗔𝗟𝗧𝗜𝗠𝗘 𝗣𝗜𝗡𝗚',
    '',
    '<blockquote>Realtime, simple, dan langsung kebaca.</blockquote>',
    '',
    '<blockquote>',
    `🤖 Telegram API : ${htmlEscape(`${telegramMs}ms`)}`,
    `🌍 Panel/Target : ${htmlEscape(target ? `${target.ms}ms` : 'N/A')}`,
    `🖥️ OS          : ${htmlEscape(stats.osName)}`,
    `🧠 CPU Model   : ${htmlEscape(stats.cpuModel)}`,
    `🌐 Datacenter  : ${htmlEscape(stats.datacenterText)}`,
    `⏳ Uptime      : ${htmlEscape(stats.uptimeText)}`,
    `📈 CPU Usage   : ${htmlEscape(`${stats.cpuPercent}%`)} [${htmlEscape(stats.cpuBar)}]`,
    `🧩 RAM Used    : ${htmlEscape(`${stats.ramUsedText} / ${stats.ramTotalText}`)} [${htmlEscape(stats.ramBar)}]`,
    `💾 Disk Used   : ${htmlEscape(`${stats.diskUsedText} / ${stats.diskTotalText}`)} [${htmlEscape(stats.diskBar)}]`,
    `Status       : ${htmlEscape(stats.statusLine)}`,
    '</blockquote>'
  ].join('\n');

  return renderCard(ctx, caption, backToMenuKeyboard(), options);
}

async function sendHelp(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  const caption = [
    '❓ 𝗕𝗔𝗡𝗧𝗨𝗔𝗡',
    '',
    '<blockquote>Pilih tombol yang tersedia lalu ikuti instruksi bot.</blockquote>',
    '',
    '• /start — buka menu utama',
    '• /menu — tampilkan menu',
    '• /profile — cek profil',
    '• /ping — cek ping realtime',
    '• /panel — pilih paket panel',
    '• /cancel — batalkan proses panel',
    '• /tools — menu tools',
    '• /downtt — download TikTok tanpa watermark',
    '• /downig — download video Instagram',
    '• /downspoty — download lagu Spotify',
    '• /hd — HD kan foto',
    '• /hdvideo — HD kan video',
    '• /downtthd — download TikTok HD 1080p 60 FPS'
  ].join('\n');

  return renderCard(ctx, caption, backToMenuKeyboard(), options);
}

async function sendSellerStatus(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  const seller = getSellerDetail(ctx.from.id);
  const caption = seller.active
    ? [
        '🤝 𝗦𝗧𝗔𝗧𝗨𝗦 𝗦𝗘𝗟𝗟𝗘𝗥',
        '',
        '<blockquote>Akun kamu sudah aktif sebagai seller.</blockquote>',
        '',
        `<b>Status</b>       : ${htmlEscape(seller.verifiedText)}`,
        `<b>Seller</b>       : ${htmlEscape(seller.statusText)}`,
        `<b>Aktif sampai</b> : ${htmlEscape(seller.expiresText)}`,
        `<b>Sisa waktu</b>   : ${htmlEscape(seller.remainingText)}`,
        `<b>Owner</b>        : ${htmlEscape(getOwnerDisplay())}`
      ].join('\n')
    : [
        '🤝 𝗦𝗧𝗔𝗧𝗨𝗦 𝗦𝗘𝗟𝗟𝗘𝗥',
        '',
        '<blockquote>Akun kamu belum terdaftar sebagai seller.</blockquote>',
        '',
        `<b>Status</b> : ${htmlEscape(seller.verifiedText)}`,
        '<b>Info</b>   : Hubungi owner untuk aktivasi seller.'
      ].join('\n');

  return renderCard(ctx, caption, backToMenuKeyboard(), options);
}

async function sendOwnerMenu(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  if (!isOwner(ctx.from.id)) {
    return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
  }

  const caption = [
    '👑 𝗢𝗪𝗡𝗘𝗥 𝗠𝗘𝗡𝗨',
    '',
    '<blockquote>Kelola seller, owner, panel, dan admin panel langsung dari sini.</blockquote>',
    '',
    '<blockquote>',
    '/addseller 12345678 30H',
    '/addseller 30H (reply user)',
    '/delseller 12345678',
    '/addowner 12345678',
    '/del ID_SERVER (hapus server panel)',
    '/listserver (lihat semua server)',
    '/ping',
    '/broadcast — pesan ke semua pengguna bot',
    '/sharemsg — pesan ke semua grup bot',
    '🛡️ Adm Panel = buat admin panel',
    '💬 Msg = menu broadcast & share msg',
    '</blockquote>'
  ].join('\n');

  return renderCard(ctx, caption, ownerMenuKeyboard(), options);
}

async function getAllPanelServers() {
  const all = [];
  let page = 1;
  while (page <= 100) {
    const response = await pteroRequest(`/api/application/servers?per_page=100&page=${page}`);
    const rows = Array.isArray(response?.data) ? response.data : [];
    all.push(...rows);
    const pagination = response?.meta?.pagination;
    if (!rows.length || !pagination || page >= Number(pagination.total_pages || page)) break;
    page++;
  }
  return all;
}

async function sendListServers(ctx, page = 1, options = {}) {
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', ownerMenuKeyboard(), options);
  try {
    const servers = await getAllPanelServers();
    const perPage = 12;
    const totalPages = Math.max(1, Math.ceil(servers.length / perPage));
    const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
    const slice = servers.slice((current - 1) * perPage, current * perPage);
    const lines = slice.map((item, index) => {
      const a = item.attributes || {};
      return `${(current - 1) * perPage + index + 1}. <b>${htmlEscape(a.name || 'Tanpa nama')}</b>\n   ID: <code>${htmlEscape(a.id)}</code> · User: ${htmlEscape(a.user ?? '-')}\n   Status: ${htmlEscape(a.status || 'unknown')} · Identifier: <code>${htmlEscape(a.identifier || '-')}</code>`;
    });
    const rows = [];
    if (current > 1) rows.push(rgbCallback('⬅️ Sebelumnya', `list_servers_${current - 1}`));
    if (current < totalPages) rows.push(rgbCallback('Selanjutnya ➡️', `list_servers_${current + 1}`));
    const keyboard = Markup.inlineKeyboard([
      ...(rows.length ? [rows] : []),
      [rgbCallback('⬅️ Owner Menu', 'owner_menu')]
    ]);
    const caption = ['🖥️ <b>LIST SERVER PANEL</b>', `Total server: <b>${servers.length}</b>`, `Halaman ${current}/${totalPages}`, '', ...(lines.length ? lines : ['Belum ada server di panel.'])].join('\n');
    return renderCard(ctx, caption, keyboard, options);
  } catch (error) {
    return renderCard(ctx, `❌ Gagal mengambil daftar server.\n\n${htmlEscape(error.message || error)}`, ownerMenuKeyboard(), options);
  }
}

function delServerConfirmKeyboard(serverId) {
  return Markup.inlineKeyboard([
    [rgbCallback('✅ YA, HAPUS SERVER', `confirm_del_server_${serverId}`)],
    [rgbCallback('❌ BATAL', 'owner_menu')]
  ]);
}

async function showDeleteServerConfirm(ctx, serverId) {
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Command ini khusus owner.');
  if (!/^\d+$/.test(String(serverId || ''))) return renderCard(ctx, 'Format: <code>/del ID_SERVER</code>\nContoh: <code>/del 123</code>', ownerMenuKeyboard());
  try {
    const response = await pteroRequest(`/api/application/servers/${Number(serverId)}`);
    const a = response?.attributes || {};
    return renderCard(ctx, `⚠️ <b>KONFIRMASI HAPUS PANEL</b>\n\nNama: ${htmlEscape(a.name || '-')}\nID: <code>${htmlEscape(a.id || serverId)}</code>\nIdentifier: <code>${htmlEscape(a.identifier || '-')}</code>\n\nServer akan dihapus permanen dari Pterodactyl. Lanjutkan?`, delServerConfirmKeyboard(serverId));
  } catch (error) {
    return renderCard(ctx, `❌ Server ID ${htmlEscape(serverId)} tidak ditemukan atau gagal diperiksa.\n\n${htmlEscape(error.message || error)}`, ownerMenuKeyboard());
  }
}

async function sendListSeller(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  if (!isOwner(ctx.from.id)) {
    return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
  }

  const sellers = Object.values(getAllSellers());
  if (!sellers.length) {
    return renderCard(ctx, '📋 Seller aktif masih kosong.', ownerMenuKeyboard(), options);
  }

  const lines = sellers.slice(0, 20).map((item, index) => `${index + 1}. ${item.userId} — ${formatRemainingTime(item.expiresAt)} lagi`);
  return renderCard(ctx, ['📋 𝗟𝗜𝗦𝗧 𝗦𝗘𝗟𝗟𝗘𝗥', '', ...lines].join('\n'), ownerMenuKeyboard(), options);
}

async function sendListOwner(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  if (!isOwner(ctx.from.id)) {
    return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
  }

  const owners = getOwners();
  const lines = [`1. ${config.ownerId} (main owner)`].concat(owners.map((id, index) => `${index + 2}. ${id}`));
  return renderCard(ctx, ['👑 𝗟𝗜𝗦𝗧 𝗢𝗪𝗡𝗘𝗥', '', ...lines].join('\n'), ownerMenuKeyboard(), options);
}

async function sendPanelServerMenu(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  const statuses = await pool.statusAll();
  const caption = [
    '🖥 <b>PILIH SERVER PANEL</b>',
    '',
    `<blockquote>${statuses.map((s) => `${s.name} : ${s.on ? '✅ ON' : '❌ OFF'}`).join('\n')}</blockquote>`,
    '',
    '<blockquote>Pilih server untuk membuat panel. Server bertanda ❌ OFF belum bisa dipakai.</blockquote>'
  ].join('\n');
  return renderCard(ctx, caption, panelServerKeyboard(statuses), options);
}

function panelServerKeyboard(statuses) {
  const rows = [];
  for (let i = 0; i < statuses.length; i += 3) {
    rows.push(statuses.slice(i, i + 3).map((s) => rgbCallback(`${s.on ? '✅' : '❌'} SERVER ${s.index}`, `pserver_${s.index}`)));
  }
  rows.push([rgbCallback('⬅️ Menu', 'menu')]);
  return Markup.inlineKeyboard(rows);
}

async function sendServerToggleMenu(ctx, options = {}) {
  const statuses = await pool.statusAll();
  const caption = [
    '🖥 <b>SERVER ON / OFF</b>',
    '',
    `<blockquote>${statuses.map((s) => `${s.name} : ${s.on ? '✅ ON' : '❌ OFF'}`).join('\n')}</blockquote>`,
    '',
    '<blockquote>Tekan tombol untuk mengaktifkan atau mematikan server. Status ✅ ON juga butuh domain dan PLTA yang valid.</blockquote>'
  ].join('\n');
  const rows = [];
  for (const s of statuses) {
    rows.push([rgbCallback(`${s.enabled ? '⏹ MATIKAN' : '▶️ NYALAKAN'} S${s.index}`, `toggle_srv_${s.index}`)]);
  }
  rows.push([rgbCallback('⬅️ Owner Menu', 'owner_menu')]);
  return renderCard(ctx, caption, Markup.inlineKeyboard(rows), options);
}

async function sendPanelMenu(ctx, options = {}, serverIndex = 1) {
  clearPendingPanel(ctx.from.id);
  const caption = [
    `🖥 <b>𝗣𝗜𝗟𝗜𝗛 𝗣𝗔𝗞𝗘𝗧 𝗣𝗔𝗡𝗘𝗟</b> · SERVER ${serverIndex}`,
    '',
    `<blockquote><b>Setelah pilih paket, kirim username panel.</b>
Contoh: tzuyashop
Kalau dibuat dari grup, data login akan dikirim ke private chat kamu.</blockquote>`,
    '',
    `<blockquote><b>📦 Paket tersedia</b>
1GB • 2GB • 3GB • 4GB • 5GB
6GB • 7GB • 8GB • 9GB • 10GB
11GB • 12GB • 13GB • 14GB • 15GB
16GB • 17GB • 18GB • 19GB • 20GB • UNLI</blockquote>`,
    '',
    `<blockquote><b>📌 Ketentuan</b>
• Garansi 15 hari
• 1x replace
• No DDoS
• Jangan di-share ke orang lain
• Dilarang untuk tindakan ilegal</blockquote>`
  ].join('\n');

  return renderCard(ctx, caption, panelPlanKeyboard(serverIndex), options);
}

async function choosePlan(ctx, planKey, options = {}, serverIndex = 1) {
  const plan = PANEL_PLANS[planKey];
  if (!plan) return renderCard(ctx, 'Paket tidak ditemukan.', panelPlanKeyboard(), options);

  const caption = [
    '✅ <b>𝗣𝗔𝗞𝗘𝗧 𝗗𝗜𝗣𝗜𝗟𝗜𝗛</b>',
    '',
    `<blockquote><b>🖥 Server</b>     : SERVER ${serverIndex}\n📦 <b>Paket</b>      : ${htmlEscape(plan.name)}
🧩 <b>RAM</b>        : ${htmlEscape(plan.memory === 0 ? 'Unlimited' : `${plan.memory} MB`)}
💾 <b>Disk</b>       : ${htmlEscape(plan.disk === 0 ? 'Unlimited' : `${plan.disk} MB`)}
🧠 <b>CPU</b>        : ${htmlEscape(plan.cpu === 0 ? 'Unlimited' : `${plan.cpu}%`)}</blockquote>`,
    '',
    `<blockquote><b>Sekarang kirim username panel.</b>
Kalau username sudah dipakai, bot akan coba pakai akhiran 1, 2, 3, dan seterusnya secara otomatis.</blockquote>`
  ].join('\n');

  const sent = await renderCard(ctx, caption, panelWaitingKeyboard(), options);
  pendingPanel.set(String(ctx.from.id), {
    mode: 'panel',
    planKey,
    serverIndex,
    chatId: getTrackedChatId(ctx, sent),
    messageId: getTrackedMessageId(ctx, sent)
  });
  return sent;
}

async function sendAdminPanelMenu(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  if (!isOwner(ctx.from.id)) {
    return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
  }

  const caption = [
    '🛡️ 𝗔𝗗𝗠 𝗣𝗔𝗡𝗘𝗟',
    '',
    '<blockquote>Kirim username admin panel yang ingin dibuat.\nAkses ini hanya untuk owner dan owner tambahan.\nTekan batal jika ingin keluar.</blockquote>'
  ].join('\n');

  const sent = await renderCard(ctx, caption, adminWaitingKeyboard(), options);
  pendingPanel.set(String(ctx.from.id), {
    mode: 'admin',
    chatId: getTrackedChatId(ctx, sent),
    messageId: getTrackedMessageId(ctx, sent)
  });
  return sent;
}

async function cancelPanel(ctx, options = {}) {
  clearPendingPanel(ctx.from.id);
  return renderCard(ctx, '❌ Proses panel dibatalkan.', backToMenuKeyboard(), options);
}

function getPanelHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'Application/vnd.pterodactyl.v1+json',
    'Content-Type': 'application/json'
  };
}

async function pteroRequest(endpoint, options = {}) {
  return pool.request(endpoint, options);
}

async function testPterodactylConnection() {
  return pteroRequest('/api/application/users?per_page=1&page=1');
}

async function getEggDetail() {
  return pteroRequest(`/api/application/nests/${Number(pool.current().nest)}/eggs/${Number(pool.current().egg)}?include=variables`);
}

async function findUserByUsername(username) {
  const query = encodeURIComponent(username);
  const response = await pteroRequest(`/api/application/users?filter[username]=${query}`);
  const rows = Array.isArray(response?.data) ? response.data : [];
  return rows.find((item) => item?.attributes?.username === username) || null;
}

async function listUsersPage(page = 1) {
  return pteroRequest(`/api/application/users?page=${Number(page) || 1}`);
}

async function scanUsersByExternalId(externalId) {
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages) {
    const response = await listUsersPage(page);
    const rows = Array.isArray(response?.data) ? response.data : [];
    const found = rows.find((item) => String(item?.attributes?.external_id || '') === String(externalId));
    if (found) return found;
    totalPages = Number(response?.meta?.pagination?.total_pages || 1);
    page += 1;
  }
  return null;
}

async function findUserByExternalId(externalId) {
  const encoded = encodeURIComponent(String(externalId));
  try {
    const filtered = await pteroRequest(`/api/application/users?filter[external_id]=${encoded}`);
    const rows = Array.isArray(filtered?.data) ? filtered.data : [];
    const found = rows.find((item) => String(item?.attributes?.external_id || '') === String(externalId));
    if (found) return found;
  } catch (_) {}
  return scanUsersByExternalId(externalId);
}

function formatUserFromPanel(attributes, password = null, meta = {}) {
  return {
    id: attributes?.id,
    username: attributes?.username,
    email: attributes?.email,
    password,
    root_admin: Boolean(attributes?.root_admin),
    existing: Boolean(meta.existing),
    external_id: attributes?.external_id || null
  };
}

async function createPanelUserWithRetry(payload, password, attempts = 5) {
  let lastError = null;
  for (let index = 0; index < attempts; index += 1) {
    try {
      const created = await pteroRequest('/api/application/users', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      return formatUserFromPanel(created?.attributes, password, { existing: false });
    } catch (error) {
      lastError = error;
      const message = String(error?.message || '');
      if (message.includes('Third Party Identifier has already been taken')) {
        payload.external_id = buildUniqueExternalId(payload.root_admin ? 'admin' : 'panel', payload.username);
        continue;
      }
      throw error;
    }
  }
  throw lastError || new Error('Gagal membuat user panel.');
}

async function ensurePanelUser(username, telegramId) {
  const existingByUsername = await findUserByUsername(username);
  if (existingByUsername) {
    const err = new Error('USERNAME_ALREADY_EXISTS');
    err.code = 'USERNAME_ALREADY_EXISTS';
    throw err;
  }

  const password = randomPassword(12);
  const payload = {
    email: `${username}@tzuya.local`,
    username,
    first_name: username,
    last_name: 'Panel',
    language: 'en',
    password,
    external_id: buildUniqueExternalId(`tg${telegramId}`, username)
  };

  return createPanelUserWithRetry(payload, password);
}

async function ensureAdminPanelUser(username, telegramId) {
  const existingByUsername = await findUserByUsername(username);
  if (existingByUsername) {
    const err = new Error('USERNAME_ALREADY_EXISTS');
    err.code = 'USERNAME_ALREADY_EXISTS';
    throw err;
  }

  const password = randomPassword(14);
  const payload = {
    email: `${username}@tzuya.local`,
    username,
    first_name: username,
    last_name: 'Admin',
    language: 'en',
    password,
    root_admin: true,
    external_id: buildUniqueExternalId(`admin${telegramId}`, username)
  };

  return createPanelUserWithRetry(payload, password);
}

async function findAvailableUsername(baseUsername) {
  const base = sanitizeUsername(baseUsername);
  if (!base || base.length < 3) {
    throw new Error('Username minimal 3 karakter dan hanya boleh huruf kecil, angka, _ atau -.');
  }

  let candidate = base;
  let counter = 0;
  while (counter <= 99) {
    const existing = await findUserByUsername(candidate);
    if (!existing) {
      return { requested: base, finalUsername: candidate, adjusted: counter > 0, counter };
    }
    counter += 1;
    candidate = appendUsernameSuffix(base, counter);
  }

  throw new Error('Tidak bisa mencari username kosong otomatis. Coba username lain.');
}

async function resolvePanelIdentity(requestedUsername, telegramId, mode = 'panel') {
  const available = await findAvailableUsername(requestedUsername);
  return {
    requested: available.requested,
    finalUsername: available.finalUsername,
    adjusted: available.adjusted,
    existingUser: false,
    reason: available.adjusted ? 'username-adjusted' : 'new-user'
  };
}

async function listNodesPage(page = 1) {
  return pteroRequest(`/api/application/nodes?page=${Number(page) || 1}`);
}

async function listNodeAllocationsPage(nodeId, page = 1) {
  return pteroRequest(`/api/application/nodes/${Number(nodeId)}/allocations?page=${Number(page) || 1}`);
}

async function findDeployableNodeIdsByLocation(locationId) {
  const wantedLocation = String(locationId || '').trim();
  let page = 1;
  let totalPages = 1;
  const nodeIds = [];

  while (page <= totalPages) {
    const response = await listNodesPage(page);
    const rows = Array.isArray(response?.data) ? response.data : [];
    for (const item of rows) {
      const attrs = item?.attributes || {};
      if (String(attrs.location_id || '') === wantedLocation) {
        nodeIds.push(attrs.id);
      }
    }
    totalPages = Number(response?.meta?.pagination?.total_pages || 1);
    page += 1;
  }

  return nodeIds;
}

async function findFreeAllocation(locationId) {
  const nodeIds = await findDeployableNodeIdsByLocation(locationId);
  if (!nodeIds.length) {
    throw new Error('Tidak ada node untuk location tersebut.');
  }

  for (const nodeId of nodeIds) {
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const response = await listNodeAllocationsPage(nodeId, page);
      const rows = Array.isArray(response?.data) ? response.data : [];
      const free = rows.find((item) => !item?.attributes?.assigned);
      if (free) {
        return {
          nodeId,
          allocationId: free.attributes.id,
          ip: free.attributes.ip,
          port: free.attributes.port
        };
      }
      totalPages = Number(response?.meta?.pagination?.total_pages || 1);
      page += 1;
    }
  }

  throw new Error('Tidak ada alokasi port kosong di location tersebut.');
}

function getEggVariableRows(eggDetail) {
  return Array.isArray(eggDetail?.relationships?.variables?.data)
    ? eggDetail.relationships.variables.data
    : Array.isArray(eggDetail?.attributes?.relationships?.variables?.data)
      ? eggDetail.attributes.relationships.variables.data
      : [];
}

function pickEggDockerImage(eggDetail) {
  const attrs = eggDetail?.attributes || {};
  if (attrs.docker_image) return attrs.docker_image;
  const images = attrs.docker_images;
  if (images && typeof images === 'object') {
    const firstKey = Object.keys(images)[0];
    if (firstKey && images[firstKey]) return images[firstKey];
  }
  return null;
}

function buildEggEnvironment(eggDetail, allocation) {
  const environment = {};
  for (const item of getEggVariableRows(eggDetail)) {
    const attrs = item?.attributes || {};
    const key = attrs.env_variable;
    if (!key) continue;
    let value = attrs.server_value;
    if (value === undefined || value === null || value === '') value = attrs.default_value;
    if (value === undefined || value === null) value = '';
    environment[key] = String(value);
  }

  if (environment.TZ === undefined || environment.TZ === '') {
    environment.TZ = config.timezone || 'Asia/Jakarta';
  }

  if (allocation) {
    if (environment.SERVER_IP === undefined || environment.SERVER_IP === '') {
      environment.SERVER_IP = String(allocation.ip || '');
    }
    if (environment.SERVER_PORT === undefined || environment.SERVER_PORT === '') {
      environment.SERVER_PORT = String(allocation.port || '');
    }
  }

  return environment;
}

async function createPanelServer({ username, plan, telegramId }) {
  const user = await ensurePanelUser(username, telegramId);
  const eggDetail = await getEggDetail();
  const allocation = await findFreeAllocation(pool.current().loc);

  const dockerImage = pickEggDockerImage(eggDetail);
  const startup = eggDetail?.attributes?.startup || undefined;
  const environment = buildEggEnvironment(eggDetail, allocation);

  const payload = {
    name: username,
    user: Number(user.id),
    egg: Number(pool.current().egg),
    environment,
    limits: {
      memory: Number(plan.memory) || 0,
      swap: 0,
      disk: Number(plan.disk) || 0,
      io: 500,
      cpu: Number(plan.cpu) || 0
    },
    feature_limits: {
      databases: 0,
      allocations: 0,
      backups: 0
    },
    allocation: {
      default: Number(allocation.allocationId)
    }
  };

  if (dockerImage) payload.docker_image = dockerImage;
  if (startup) payload.startup = startup;

  const createdServer = await pteroRequest('/api/application/servers', {
    method: 'POST',
    body: JSON.stringify(payload)
  });

  return {
    user,
    server: createdServer,
    allocation,
    egg: eggDetail?.attributes || {}
  };
}


async function deliverPanelResult(ctx, state, caption, groupNotice, keyboard = backToMenuKeyboard()) {
  if (!['group', 'supergroup'].includes(ctx.chat?.type)) {
    const edited = await editTrackedMessage(state, caption, keyboard);
    if (!edited) await renderCard(ctx, caption, keyboard);
    return true;
  }

  try {
    await sendDirectCard(ctx.from.id, caption, keyboard);
    const shortCaption = groupNotice || '✅ Data panel sudah dikirim ke private chat kamu.';
    const edited = await editTrackedMessage(state, shortCaption, backToMenuKeyboard());
    if (!edited) await ctx.reply(shortCaption, backToMenuKeyboard());
    return true;
  } catch (error) {
    console.error('[DM PANEL RESULT ERROR]', error);
    const failText = '❌ Gagal kirim data panel ke private chat. Silakan /start bot dulu lalu ulangi.';
    const edited = await editTrackedMessage(state, failText, backToMenuKeyboard());
    if (!edited) await ctx.reply(failText);
    return false;
  }
}

function formatPanelCreatedAt(date = new Date()) {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: config.timezone || 'Asia/Jakarta',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  }).format(date);
}

function escapeTelegramHtml(value) {
  return String(value ?? '-')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function notifyOwnerNewPanel(ctx, { plan, username, userId, password }) {
  const channelId = String(config.ownerChannelId || '').trim();
  if (!channelId) {
    console.warn('[OWNER PANEL NOTIFICATION] ownerChannelId belum diisi di config.js');
    return false;
  }

  const displayName = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') || 'User';
  const createdBy = ctx.from?.username
    ? `@${ctx.from.username}`
    : displayName;
  const message = [
    '◆ <b>PANEL BARU DIBUAT</b>',
    '',
    '<blockquote>',
    `◆ <b>Tipe:</b> ${escapeTelegramHtml(plan?.name || '-')}`,
    `◉ <b>Username:</b> ${escapeTelegramHtml(username)}`,
    `⌁ <b>UID:</b> <code>${escapeTelegramHtml(userId)}</code>`,
    `◆ <b>Password:</b> <code>${escapeTelegramHtml(password || '-')}</code>`,
    `◷ <b>Waktu:</b> ${escapeTelegramHtml(formatPanelCreatedAt())}`,
    `◉ <b>Dibuat oleh:</b> ${escapeTelegramHtml(createdBy)}`,
    '</blockquote>',
    '',
    '<blockquote>◆ Notifikasi otomatis sistem panel · detail lengkap dikirim ke DM pembuat</blockquote>'
  ].join('\n');

  try {
    await rich.send(channelId, { tg: message });
    return true;
  } catch (error) {
    console.error('[OWNER PANEL NOTIFICATION ERROR]', error?.message || error);
    return false;
  }
}

async function handlePendingPanelInput(ctx) {
  const pending = pendingPanel.get(String(ctx.from.id));
  return pool.withServer(pending?.serverIndex, () => handlePendingPanelInputInner(ctx));
}

async function handlePendingPanelInputInner(ctx) {
  const state = pendingPanel.get(String(ctx.from.id));
  if (!state) return false;
  if (String(state.chatId || '') !== String(ctx.chat?.id || '')) return false;

  const rawText = (ctx.message?.text || '').trim();
  if (!rawText || rawText.startsWith('/')) return false;

  const username = sanitizeUsername(rawText);
  if (username.length < 3) {
    const waitKeyboard = state.mode === 'admin' ? adminWaitingKeyboard() : panelWaitingKeyboard();
    const edited = await editTrackedMessage(state, '❌ Username minimal 3 karakter dan hanya boleh huruf kecil, angka, _ atau -.', waitKeyboard);
    if (!edited) await renderCard(ctx, '❌ Username minimal 3 karakter dan hanya boleh huruf kecil, angka, _ atau -.', waitKeyboard);
    await tryDeleteUserInput(ctx);
    return true;
  }

  pendingPanel.delete(String(ctx.from.id));
  await tryDeleteUserInput(ctx);

  if (state.mode === 'admin') {
    if (!isOwner(ctx.from.id)) {
      const edited = await editTrackedMessage(state, '❌ Menu ini khusus owner.', backToMenuKeyboard());
      if (!edited) await renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard());
      return true;
    }

    await editTrackedMessage(state, `⏳ Sedang menyiapkan admin panel untuk username ${htmlEscape(username)}...`, backToMenuKeyboard());

    try {
      const identity = await resolvePanelIdentity(username, ctx.from.id, 'admin');
      const admin = await ensureAdminPanelUser(identity.finalUsername, ctx.from.id);
      const finalUsername = admin.username || identity.finalUsername;
      const loginPassword = admin.password || 'Password lama / existing user';
      const caption = [
        '✅ <b>𝗔𝗗𝗠 𝗣𝗔𝗡𝗘𝗟 𝗕𝗘𝗥𝗛𝗔𝗦𝗜𝗟</b>',
        '',
        '<blockquote><b>🛡️ DATA LOGIN ADMIN</b>',
        `🔗 <b>Login</b>      : ${htmlEscape(cleanDomain(pool.current().domain))}`,
        `👤 <b>Username</b>   : ${htmlEscape(finalUsername)}`,
        `🔑 <b>Password</b>   : ${htmlEscape(loginPassword)}`,
        `🧾 <b>Status</b>     : Admin panel baru dibuat`,
        identity.adjusted ? `📝 <b>Catatan</b>    : Username diminta ${htmlEscape(identity.requested)}, sistem memakai ${htmlEscape(finalUsername)}` : `📝 <b>Catatan</b>    : Username dipakai langsung tanpa perubahan`,
        `👑 <b>Owner</b>      : ${htmlEscape(getOwnerDisplay())}`,
        '</blockquote>'
      ].join('\n');

      const keyboard = resultActionKeyboard(cleanDomain(pool.current().domain), finalUsername, loginPassword);
      await deliverPanelResult(ctx, state, caption, '✅ Admin panel berhasil dibuat dan dikirim ke private chat kamu.', keyboard);
      return true;
    } catch (error) {
      if (error?.code === 'USERNAME_ALREADY_EXISTS' || String(error?.message || '').includes('USERNAME_ALREADY_EXISTS')) {
        const edited = await editTrackedMessage(state, '❌ Username sudah dipakai, harap ganti nama.', backToMenuKeyboard());
        if (!edited) await renderCard(ctx, '❌ Username sudah dipakai, harap ganti nama.', backToMenuKeyboard());
        return true;
      }
      const fail = `❌ Gagal membuat admin panel\n\n${htmlEscape(error.message)}`;
      const edited = await editTrackedMessage(state, fail, backToMenuKeyboard());
      if (!edited) await renderCard(ctx, fail, backToMenuKeyboard());
      return true;
    }
  }

  const plan = PANEL_PLANS[state.planKey];
  if (!plan) {
    const edited = await editTrackedMessage(state, '❌ Paket panel tidak valid. Ulangi dari menu panel.', backToMenuKeyboard());
    if (!edited) await renderCard(ctx, '❌ Paket panel tidak valid. Ulangi dari menu panel.', backToMenuKeyboard());
    return true;
  }

  await editTrackedMessage(state, `⏳ Sedang menyiapkan panel ${htmlEscape(plan.name)} untuk username ${htmlEscape(username)}...`, backToMenuKeyboard());

  try {
    const identity = await resolvePanelIdentity(username, ctx.from.id, 'panel');
    const result = await createPanelServer({ username: identity.finalUsername, plan, telegramId: ctx.from.id });
    const serverAttr = result.server?.attributes || {};
    const finalUsername = result.user?.username || identity.finalUsername;
    const loginPassword = result.user?.password || 'Password lama / existing user';

    await notifyOwnerNewPanel(ctx, {
      plan,
      username: finalUsername,
      userId: ctx.from.id,
      password: loginPassword
    });

    const caption = [
      '✅ <b>𝗣𝗔𝗡𝗘𝗟 𝗕𝗘𝗥𝗛𝗔𝗦𝗜𝗟 𝗗𝗜𝗕𝗨𝗔𝗧</b>',
      '',
      '<blockquote><b>📦 DATA LOGIN PANEL</b>',
      `🔗 <b>Login</b>      : ${htmlEscape(cleanDomain(pool.current().domain))}`,
      `👤 <b>Username</b>   : ${htmlEscape(finalUsername)}`,
      `🔑 <b>Password</b>   : ${htmlEscape(loginPassword)}`,
      `📦 <b>Paket</b>      : ${htmlEscape(plan.name)}`,
      `🧩 <b>RAM</b>        : ${htmlEscape(plan.memory === 0 ? 'Unlimited' : `${plan.memory} MB`)}`,
      `💾 <b>Disk</b>       : ${htmlEscape(plan.disk === 0 ? 'Unlimited' : `${plan.disk} MB`)}`,
      `🧠 <b>CPU</b>        : ${htmlEscape(plan.cpu === 0 ? 'Unlimited' : `${plan.cpu}%`)}`,
      `🆔 <b>Server ID</b>  : ${htmlEscape(serverAttr.identifier || serverAttr.uuid || '-')}`,
      `♻️ <b>Status</b>     : User panel baru dibuat`,
      identity.adjusted ? `📝 <b>Catatan</b>    : Username diminta ${htmlEscape(identity.requested)}, sistem memakai ${htmlEscape(finalUsername)}` : `📝 <b>Catatan</b>    : Username dipakai langsung tanpa perubahan`,
      `👑 <b>Owner</b>      : ${htmlEscape(getOwnerDisplay())}`,
      '</blockquote>',
      '',
      '<blockquote><b>📌 KETENTUAN</b>\n• Garansi 15 hari\n• 1x replace\n• No DDoS\n• Jangan di-share ke orang lain\n• Dilarang untuk tindakan ilegal</blockquote>'
    ].join('\n');

    const keyboard = resultActionKeyboard(cleanDomain(pool.current().domain), finalUsername, loginPassword);
    await deliverPanelResult(ctx, state, caption, '✅ Panel berhasil dibuat dan dikirim ke private chat kamu.', keyboard);
    return true;
  } catch (error) {
    if (error?.code === 'USERNAME_ALREADY_EXISTS' || String(error?.message || '').includes('USERNAME_ALREADY_EXISTS')) {
      const edited = await editTrackedMessage(state, '❌ Username sudah dipakai, harap ganti nama.', backToMenuKeyboard());
      if (!edited) await renderCard(ctx, '❌ Username sudah dipakai, harap ganti nama.', backToMenuKeyboard());
      return true;
    }

    const fail = `❌ Gagal membuat panel\n\n${htmlEscape(error.message)}`;
    const edited = await editTrackedMessage(state, fail, backToMenuKeyboard());
    if (!edited) await renderCard(ctx, fail, backToMenuKeyboard());
    return true;
  }
}

async function sendSellerActivationDm(targetId, sellerData, addedBy) {
  const expiresText = sellerData?.expiresAt ? formatDateId(sellerData.expiresAt) : 'Aktif';
  const remainingText = sellerData?.expiresAt ? formatRemainingTime(sellerData.expiresAt) : 'Aktif';
  const caption = [
    '✅ 𝗔𝗞𝗦𝗘𝗦 𝗦𝗘𝗟𝗟𝗘𝗥 𝗔𝗞𝗧𝗜𝗙',
    '',
    '<blockquote>',
    `🛡️ Status      : Verified ✅`,
    `🛒 Seller      : Aktif ✅`,
    `📅 Aktif sampai: ${htmlEscape(expiresText)}`,
    `⏳ Sisa waktu  : ${htmlEscape(remainingText)}`,
    `👑 Oleh owner  : ${htmlEscape(addedBy)}`,
    '</blockquote>',
    '',
    'Silakan buka menu bot untuk mulai menggunakan layanan.'
  ].join('\n');

  return rich.send(targetId, { tg: caption, image: MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : '' });
}

bot.catch(async (error, ctx) => {
  console.error('[TELEGRAF ERROR]', error);
  try {
    if (ctx && typeof ctx.reply === 'function') {
      await renderCard(ctx, '❌ Terjadi error saat memproses request.', backToMenuKeyboard());
    }
  } catch (replyError) {
    console.error('[REPLY ERROR]', replyError);
  }
});

bot.use(async (ctx, next) => {
  const chatType = ctx.chat?.type;

  // Catat grup secara otomatis saat bot menerima update dari grup, termasuk update
  // keanggotaan. Telegram tidak menyediakan daftar lengkap semua grup bot melalui API.
  if (chatType === 'group' || chatType === 'supergroup') {
    try {
      const data = getPrayerDb();
      const groupId = String(ctx.chat.id);
      if (!data.groups.includes(groupId)) {
        data.groups.push(groupId);
        savePrayerDb(data);
        console.log(`[PRAYER] Grup terdaftar otomatis: ${groupId}`);
      }
    } catch (error) {
      console.error('[PRAYER GROUP REGISTER]', error.message || error);
    }
  }

  // v3: semua ctx.reply memakai Rich Message (fallback otomatis ke pesan biasa).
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

  // Bot hanya dapat dipakai di grup; private chat khusus owner bot.
  if (chatType === 'private' && !isOwner(ctx.from?.id)) {
    if (ctx.callbackQuery) {
      try { await ctx.answerCbQuery('Bot hanya dapat digunakan di grup. PV khusus owner.', { show_alert: true }); } catch (_) {}
    } else if (ctx.message) {
      try { await ctx.reply('⛔ Bot ini hanya dapat digunakan di grup. Private chat khusus owner bot.'); } catch (_) {}
    }
    return;
  }
  return next();
});

// Catat grup segera saat bot ditambahkan ke grup, tanpa perlu /prayergroup.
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

features.register({
  bot,
  rgbCallback,
  isOwner,
  safeAnswer,
  getUserIds: () => Object.keys(readJsonSafe(LIMIT_FILE, { users: {} }).users || {}),
  getGroupIds: () => getPrayerGroupIds()
});
v4.register({ bot, rgbCallback, isOwner, safeAnswer });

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

bot.command('profile', async (ctx) => {
  try {
    await sendProfile(ctx);
  } catch (error) {
    console.error('[PROFILE COMMAND ERROR]', error);
    await ctx.reply('❌ Profil gagal dimuat.');
  }
});

bot.command('limit', async (ctx) => {
  try {
    await sendLimit(ctx);
  } catch (error) {
    console.error('[LIMIT COMMAND ERROR]', error);
    await ctx.reply('❌ Informasi limit gagal dimuat.');
  }
});

bot.command('ping', async (ctx) => {
  try {
    await sendPing(ctx);
  } catch (error) {
    console.error('[PING COMMAND ERROR]', error);
    await ctx.reply('❌ Ping gagal dimuat.');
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

bot.command('richtest', async (ctx) => {
  if (!isOwner(ctx.from.id)) return ctx.replyPlain ? ctx.replyPlain('❌ Command ini khusus owner.') : null;
  const report = await rich.diagnose(ctx.chat.id, MENU_IMAGE_IS_REMOTE ? MENU_IMAGE_PATH : '');
  return (ctx.replyPlain || ctx.reply.bind(ctx))(`🔎 DIAGNOSA RICH MESSAGE\n\n${report}`);
});

bot.command('pterotest', async (ctx) => {
  if (!isOwner(ctx.from.id)) return ctx.reply('❌ Command ini khusus owner.');
  try {
    const result = await testPterodactylConnection();
    const total = Number(result?.meta?.pagination?.total ?? 0);
    return ctx.reply(
      `✅ Koneksi Pterodactyl berhasil.\n\n🌐 Domain : ${cleanDomain(pool.current().domain)}\n🔑 PLTA   : terdeteksi\n👤 Total User Panel : ${Number.isFinite(total) ? total : 0}`
    );
  } catch (error) {
    return ctx.reply(`❌ Pterodactyl gagal diakses.\n\n${String(error?.message || error)}`);
  }
});

bot.command('panel', async (ctx) => {
  try {
    await sendPanelServerMenu(ctx);
  } catch (error) {
    console.error('[PANEL COMMAND ERROR]', error);
    await ctx.reply('❌ Menu panel gagal dimuat.');
  }
});

bot.command('adminpanel', async (ctx) => {
  try {
    await sendAdminPanelMenu(ctx);
  } catch (error) {
    console.error('[ADMIN PANEL COMMAND ERROR]', error);
    await ctx.reply('❌ Menu admin panel gagal dimuat.');
  }
});

bot.command('cancel', async (ctx) => cancelPanel(ctx));
bot.command('listseller', async (ctx) => sendListSeller(ctx));
bot.command('listowner', async (ctx) => sendListOwner(ctx));
bot.command('listlimit', async (ctx) => sendLimit(ctx));

bot.command('addseller', async (ctx) => {
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Command ini khusus owner.');
  const args = (ctx.message.text || '').trim().split(/\s+/).slice(1);
  const { targetId, days } = parseAddSellerCommand(ctx, args);

  if (!targetId || !days) {
    return renderCard(ctx, 'Format: /addseller 12345678 30H atau reply user lalu /addseller 30H');
  }

  const sellerData = activateSeller(targetId, days, ctx.from.id);
  addReseller(targetId);

  if (!sellerData) {
    if (ctx.chat?.type === 'private') return renderCard(ctx, '❌ Gagal mengaktifkan seller, coba lagi.');
    return ctx.reply('❌ Gagal mengaktifkan seller, coba lagi.');
  }

  const sellerExpiresText = sellerData?.expiresAt ? formatDateId(sellerData.expiresAt) : `${days} Hari`;
  const sellerRemainingText = sellerData?.expiresAt ? formatRemainingTime(sellerData.expiresAt) : `${days} Hari`;
  let notice = `✅ Seller ${targetId} aktif ${days} hari.
Expired: ${sellerExpiresText}
Sisa waktu: ${sellerRemainingText}
Data dikirim ke private chat target.`;
  try {
    await sendSellerActivationDm(targetId, sellerData, getDisplayUsername(ctx));
  } catch (_) {
    notice = `✅ Seller ${targetId} aktif ${days} hari.
Expired: ${sellerExpiresText}
Sisa waktu: ${sellerRemainingText}
Tetapi DM gagal, pastikan user sudah /start bot.`;
  }

  if (ctx.chat?.type === 'private') return renderCard(ctx, notice, backToMenuKeyboard());
  return ctx.reply(notice);
});

bot.command('delseller', async (ctx) => {
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Command ini khusus owner.');
  const args = (ctx.message.text || '').trim().split(/\s+/).slice(1);
  const userId = resolveTargetUserId(ctx, args);
  if (!userId) return renderCard(ctx, 'Format: /delseller lalu reply user / isi user_id');
  removeSeller(userId);
  removeReseller(userId);
  if (ctx.chat?.type === 'private') return renderCard(ctx, `✅ Seller ${userId} berhasil dihapus.`, backToMenuKeyboard());
  return ctx.reply(`✅ Seller ${userId} berhasil dihapus.`);
});

bot.command('listserver', async (ctx) => sendListServers(ctx, 1));
bot.command('del', async (ctx) => {
  if (!isOwner(ctx.from.id)) return ctx.reply('❌ Command ini khusus owner.');
  const serverId = (ctx.message.text || '').trim().split(/\s+/)[1];
  if (!serverId) return renderCard(ctx, 'Cara pakai: <code>/del ID_SERVER</code>\nContoh: <code>/del 123</code>', ownerMenuKeyboard());
  return showDeleteServerConfirm(ctx, serverId);
});

bot.command('addowner', async (ctx) => {
  if (!isPrimaryOwner(ctx.from.id)) return renderCard(ctx, '❌ Command ini hanya untuk main owner.');
  const args = (ctx.message.text || '').trim().split(/\s+/).slice(1);
  const userId = resolveTargetUserId(ctx, args);
  if (!userId) return renderCard(ctx, 'Format: /addowner lalu reply user / isi user_id');
  addOwner(userId);
  if (ctx.chat?.type === 'private') return renderCard(ctx, `✅ Owner tambahan ${userId} berhasil ditambahkan.`, backToMenuKeyboard());
  return ctx.reply(`✅ Owner tambahan ${userId} berhasil ditambahkan.`);
});

bot.action(/^list_servers_(\d+)$/, async (ctx) => {
  await safeAnswer(ctx);
  await sendListServers(ctx, Number(ctx.match[1]), { edit: true });
});
bot.action('del_panel_help', async (ctx) => {
  await safeAnswer(ctx);
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', ownerMenuKeyboard(), { edit: true });
  return renderCard(ctx, '🗑️ <b>HAPUS PANEL</b>\n\nKirim perintah dengan ID server:\n<code>/del 123</code>\n\nBot akan meminta konfirmasi sebelum menghapus server.', ownerMenuKeyboard(), { edit: true });
});
bot.action(/^confirm_del_server_(\d+)$/, async (ctx) => {
  await safeAnswer(ctx, 'Memproses penghapusan...');
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Akses ditolak.', ownerMenuKeyboard(), { edit: true });
  const serverId = ctx.match[1];
  try {
    await pteroRequest(`/api/application/servers/${Number(serverId)}`, { method: 'DELETE' });
    serverStatusCache = { ts: 0, data: null };
    return renderCard(ctx, `✅ Server ID <code>${htmlEscape(serverId)}</code> berhasil dihapus dari Pterodactyl.`, ownerMenuKeyboard(), { edit: true });
  } catch (error) {
    return renderCard(ctx, `❌ Gagal menghapus server ${htmlEscape(serverId)}.\n\n${htmlEscape(error.message || error)}`, ownerMenuKeyboard(), { edit: true });
  }
});

bot.action('menu', async (ctx) => { await safeAnswer(ctx); await sendMenu(ctx, { edit: true }); });
bot.action('profile', async (ctx) => { await safeAnswer(ctx); await sendProfile(ctx, { edit: true }); });
bot.action('ping', async (ctx) => { await safeAnswer(ctx, 'Pong'); await sendPing(ctx, { edit: true }); });
bot.action('seller_status', async (ctx) => { await safeAnswer(ctx); await sendSellerStatus(ctx, { edit: true }); });
bot.action('help', async (ctx) => { await safeAnswer(ctx); await sendHelp(ctx, { edit: true }); });
bot.action('owner_menu', async (ctx) => { await safeAnswer(ctx); await sendOwnerMenu(ctx, { edit: true }); });
bot.action('admin_panel', async (ctx) => { await safeAnswer(ctx); await sendAdminPanelMenu(ctx, { edit: true }); });
bot.action('list_seller', async (ctx) => { await safeAnswer(ctx); await sendListSeller(ctx, { edit: true }); });
bot.action('list_owner', async (ctx) => { await safeAnswer(ctx); await sendListOwner(ctx, { edit: true }); });
bot.action('panel_menu', async (ctx) => { await safeAnswer(ctx); await sendPanelServerMenu(ctx, { edit: true }); });
bot.action('cancel_panel', async (ctx) => { await safeAnswer(ctx, 'Dibatalkan'); await cancelPanel(ctx, { edit: true }); });

bot.action(/^pserver_([1-5])$/, async (ctx) => {
  const index = Number(ctx.match[1]);
  const s = await pool.status(index);
  if (!s.on) {
    await safeAnswer(ctx, `${s.name} OFF: ${s.reason}`);
    return sendPanelServerMenu(ctx, { edit: true });
  }
  await safeAnswer(ctx, s.name);
  await sendPanelMenu(ctx, { edit: true }, index);
});

bot.action(/^plan_([a-z0-9]+)(?:_s([1-5]))?$/, async (ctx) => {
  const planKey = ctx.match[1];
  if (!PANEL_PLANS[planKey]) return safeAnswer(ctx, 'Paket tidak ditemukan');
  const index = Number(ctx.match[2] || pool.current().index);
  const s = await pool.status(index);
  if (!s.on) {
    await safeAnswer(ctx, `${s.name} OFF: ${s.reason}`);
    return sendPanelServerMenu(ctx, { edit: true });
  }
  await safeAnswer(ctx, `Paket ${PANEL_PLANS[planKey].name}`);
  await choosePlan(ctx, planKey, { edit: true }, index);
});

bot.action('list_cadp', async (ctx) => {
  await safeAnswer(ctx);
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), { edit: true });
  return sendServerToggleMenu(ctx, { edit: true });
});

bot.action(/^toggle_srv_([1-5])$/, async (ctx) => {
  if (!isOwner(ctx.from.id)) return safeAnswer(ctx, 'Khusus owner');
  const index = Number(ctx.match[1]);
  const current = pool.describe(index);
  pool.setEnabled(index, !current.enabled);
  await safeAnswer(ctx, `${current.name} ${current.enabled ? 'dimatikan' : 'dinyalakan'}`);
  return sendServerToggleMenu(ctx, { edit: true });
});

bot.command('listcadp', async (ctx) => {
  if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Command ini khusus owner.', backToMenuKeyboard());
  return sendServerToggleMenu(ctx);
});

bot.action(/^copy_user:(.+)$/s, async (ctx) => {
  const value = ctx.match[1] || '-';
  try {
    await ctx.answerCbQuery(`Username: ${value}`, { show_alert: true });
  } catch (_) {}
});

bot.action(/^copy_pass:(.+)$/s, async (ctx) => {
  const value = ctx.match[1] || '-';
  try {
    await ctx.answerCbQuery(`Password: ${value}`, { show_alert: true });
  } catch (_) {}
});

bot.action('copy_pass_existing', async (ctx) => {
  try {
    await ctx.answerCbQuery('Password: gunakan password existing / lama user ini.', { show_alert: true });
  } catch (_) {}
});

// Siapa pun yang mengetik `add` di grup otomatis mendapat akses reseller permanen.
// Catatan: ini memang terbuka untuk semua anggota grup sesuai permintaan pemilik bot.
bot.hears(/^add$/i, async (ctx, next) => {
  const chatType = ctx.chat?.type;
  if (!['group', 'supergroup'].includes(chatType)) return next();
  const user = ctx.from;
  if (!user || user.is_bot) return;
  const userId = String(user.id);
  try {
    addReseller(userId);
    return ctx.reply('✅ Kamu berhasil ditambahkan ke reseller.');
  } catch (error) {
    console.error('[AUTO ADD RESELLER]', error.message || error);
    return ctx.reply('❌ Gagal menambahkan kamu ke reseller. Coba lagi nanti.');
  }
});

bot.on('text', async (ctx, next) => {
  const handled = await handlePendingPanelInput(ctx);
  if (handled) return;
  return next();
});

// =========================
// AUTO PERINGATAN WAKTU SHOLAT
// Jakarta, WIB, metode KEMENAG (AlAdhan method 20)
// =========================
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
  const db = getPrayerDb();
  const sentKey = `${dateKey}:${prayerKey}:${prayerTime}`;
  if (db.sent[sentKey]) return;

  const text = [
    '🕌 <b>PERINGATAN WAKTU SHOLAT</b>',
    '',
    `🕐 <b>${PRAYER_NAMES[prayerKey]}</b> telah masuk.`,
    `⏰ Waktu: <b>${prayerTime} WIB</b>`,
    '📍 Jakarta, Indonesia',
    '',
    'Mari tunaikan sholat tepat waktu. Tinggalkan aktivitas sejenak, ambil wudhu, dan semoga ibadah kita diterima Allah SWT.'
  ].join('\n');

  const groupIds = getPrayerGroupIds();
  let sentCount = 0;
  for (const groupId of groupIds) {
    try {
      await rich.send(groupId, { tg: text });
      sentCount += 1;
    } catch (error) {
      console.error(`[PRAYER SEND GROUP ${groupId}]`, error.message || error);
    }
  }

  db.sent[sentKey] = { sentAt: new Date().toISOString(), recipients: sentCount };
  const keys = Object.keys(db.sent);
  if (keys.length > 100) {
    for (const key of keys.slice(0, keys.length - 100)) delete db.sent[key];
  }
  savePrayerDb(db);
  console.log(`[PRAYER] ${PRAYER_NAMES[prayerKey]} ${prayerTime} WIB -> ${sentCount} grup`);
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
  console.log('[PRAYER] Pengingat otomatis Jakarta aktif; target semua grup yang sudah terdeteksi saat bot menerima update/ditambahkan.');
}

async function launch() {
  try {
    const me = await bot.telegram.getMe();
    console.log('[DB CHECK]', {
      isSeller: typeof db.isSeller,
      isReseller: typeof db.isReseller,
      getSeller: typeof db.getSeller,
      getOwners: typeof db.getOwners
    });
    console.log(`[STARTED] @${me.username} is running`);
    const configuredServers = pool.list().filter((s) => s.configured).length;
    console.log(`[PTERO] Server configured: ${configuredServers}/${pool.COUNT}`);
    await bot.launch();
    startPrayerScheduler();
  } catch (error) {
    console.error('[BOOT ERROR]', error);
    process.exit(1);
  }
}

launch();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
