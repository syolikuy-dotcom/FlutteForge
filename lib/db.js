const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

const DB_DIR = path.join(__dirname, '..', 'database');
const LIMIT_FILE = path.join(DB_DIR, 'limit.json');
const OWNER_FILE = path.join(DB_DIR, 'owner.json');
const BUILDS_FILE = path.join(DB_DIR, 'builds.json');
const SETTINGS_FILE = path.join(DB_DIR, 'settings.json');

// In-memory worker token pool (never written to plaintext disk files)
const runtimeWorkers = [];

function parseEnvWorkerTokens() {
  const list = [];
  const primary = String(process.env.GITHUB_TOKEN || config.github?.token || '').trim();
  if (primary) list.push(primary);
  const extraRaw = String(process.env.GITHUB_WORKERS || config.github?.workerTokens || '').trim();
  if (extraRaw) {
    for (const part of extraRaw.split(/[\s,;]+/)) {
      const t = part.trim();
      if (t && !list.includes(t)) list.push(t);
    }
  }
  return list;
}

function workerIdForToken(token) {
  return `w_${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8)}`;
}

// Seed initial env tokens into memory
for (const tok of parseEnvWorkerTokens()) {
  const id = workerIdForToken(tok);
  if (!runtimeWorkers.some((w) => w.id === id)) {
    runtimeWorkers.push({
      id,
      token: tok,
      login: '',
      repo: config.github?.repoName || 'flutterforge-builds',
      healthy: true,
      addedAt: new Date().toISOString()
    });
  }
}

function ensureDir() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
}

function ensureFile(filePath, defaultValue) {
  ensureDir();
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(defaultValue, null, 2));
  }
}

function readJson(filePath, defaultValue) {
  ensureFile(filePath, defaultValue);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    fs.writeFileSync(filePath, JSON.stringify(defaultValue, null, 2));
    return defaultValue;
  }
}

function writeJson(filePath, data) {
  ensureDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

// =========================================================
// OWNERS
// =========================================================
function getOwnerDb() {
  const db = readJson(OWNER_FILE, { users: [] });
  if (!Array.isArray(db.users)) db.users = [];
  return db;
}

function getOwners() {
  return getOwnerDb().users;
}

function isAdditionalOwner(userId) {
  return getOwners().includes(String(userId));
}

function addOwner(userId) {
  const db = getOwnerDb();
  const id = String(userId);
  if (!db.users.includes(id)) db.users.push(id);
  writeJson(OWNER_FILE, db);
  return db.users;
}

function removeOwner(userId) {
  const db = getOwnerDb();
  db.users = db.users.filter((id) => id !== String(userId));
  writeJson(OWNER_FILE, db);
  return db.users;
}

// =========================================================
// USERS (100% Free & Unlimited, Only Owner & User roles)
// =========================================================
function getLimitDb() {
  const db = readJson(LIMIT_FILE, { users: {} });
  if (!db.users || typeof db.users !== 'object') db.users = {};
  return db;
}

function normalizeUserRecord(id, raw) {
  const rec = raw && typeof raw === 'object' ? { ...raw } : {};
  return {
    userId: String(id),
    username: rec.username || '',
    totalBuilds: Number.isFinite(Number(rec.totalBuilds)) ? Number(rec.totalBuilds) : 0,
    successBuilds: Number.isFinite(Number(rec.successBuilds)) ? Number(rec.successBuilds) : 0,
    failedBuilds: Number.isFinite(Number(rec.failedBuilds)) ? Number(rec.failedBuilds) : 0,
    updatedAt: rec.updatedAt || new Date().toISOString()
  };
}

function touchUser(userId, username = '') {
  const id = String(userId);
  const db = getLimitDb();
  const existed = Boolean(db.users[id]);
  const normalized = normalizeUserRecord(id, db.users[id]);
  if (username && normalized.username !== username) {
    normalized.username = username;
    normalized.updatedAt = new Date().toISOString();
  }
  if (!existed || JSON.stringify(normalized) !== JSON.stringify(db.users[id])) {
    db.users[id] = normalized;
    writeJson(LIMIT_FILE, db);
  }
  return db.users[id];
}

function getUserAccount(userId, isOwnerCheck = false) {
  const rec = touchUser(userId);
  const roleKey = isOwnerCheck ? 'owner' : 'user';
  const roleDef = (config.roles && config.roles[roleKey]) || {
    key: roleKey,
    name: isOwnerCheck ? 'Owner' : 'User',
    badge: isOwnerCheck ? '👑' : '👤',
    unlimited: true,
    modes: ['debug', 'release', 'aab', 'split-apk']
  };
  return {
    ...rec,
    effectiveRole: roleKey,
    roleDef,
    unlimited: true
  };
}

function recordBuildResult(userId, success) {
  const id = String(userId);
  const db = getLimitDb();
  const current = touchUser(id);
  db.users[id] = {
    ...current,
    totalBuilds: Number(current.totalBuilds || 0) + 1,
    successBuilds: Number(current.successBuilds || 0) + (success ? 1 : 0),
    failedBuilds: Number(current.failedBuilds || 0) + (success ? 0 : 1),
    updatedAt: new Date().toISOString()
  };
  writeJson(LIMIT_FILE, db);
  return db.users[id];
}

function getAllUsers() {
  return getLimitDb().users;
}

function getGlobalBuildStats() {
  const users = getAllUsers();
  let totalUsers = 0;
  let totalSuccess = 0;
  let totalFailed = 0;
  for (const rec of Object.values(users)) {
    totalUsers += 1;
    totalSuccess += Number(rec?.successBuilds || 0);
    totalFailed += Number(rec?.failedBuilds || 0);
  }
  const totalFinished = totalSuccess + totalFailed;
  const successRate = totalFinished > 0 ? ((totalSuccess / totalFinished) * 100).toFixed(1) : '100.0';
  return { totalUsers, totalSuccess, totalFailed, totalFinished, successRate };
}

// =========================================================
// BUILD HISTORY & RUNTIME SETTINGS
// =========================================================
function saveBuildHistory(entry) {
  const db = readJson(BUILDS_FILE, { builds: [] });
  if (!Array.isArray(db.builds)) db.builds = [];
  const idx = db.builds.findIndex((b) => b.id === entry.id);
  if (idx >= 0) db.builds[idx] = { ...db.builds[idx], ...entry };
  else db.builds.unshift(entry);
  if (db.builds.length > 200) db.builds = db.builds.slice(0, 200);
  writeJson(BUILDS_FILE, db);
  return entry;
}

function getBuildHistory(limit = 20, userId = null) {
  const db = readJson(BUILDS_FILE, { builds: [] });
  const list = Array.isArray(db.builds) ? db.builds : [];
  const filtered = userId ? list.filter((b) => String(b.userId) === String(userId)) : list;
  return filtered.slice(0, limit);
}

function getBuildById(buildId) {
  const db = readJson(BUILDS_FILE, { builds: [] });
  const list = Array.isArray(db.builds) ? db.builds : [];
  return list.find((b) => b.id === String(buildId)) || null;
}

const DEFAULT_SETTINGS = {
  notifyChannelId: '',
  notif: {
    queued: true,
    progress: true,
    success: true
  },
  githubRepo: '',
  flutterChannel: '',
  flutterVersion: '',
  publicDownloadUrl: '',
  maxPerWorker: Number(config.build?.maxPerWorker || 10),
  maintenanceMode: false,
  groupOnly: null
};

function getSettings() {
  const saved = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    notif: { ...DEFAULT_SETTINGS.notif, ...(saved.notif || {}) }
  };
}

function updateSettings(patch = {}) {
  const current = getSettings();
  const next = {
    ...current,
    ...patch,
    notif: { ...current.notif, ...(patch.notif || {}) }
  };
  writeJson(SETTINGS_FILE, next);
  return next;
}

function getNotifyChannelId() {
  const settings = getSettings();
  return String(settings.notifyChannelId || config.ownerChannelId || '').trim();
}

// =========================================================
// MULTI-WORKER GITHUB TOKEN POOL (In-Memory Only)
// =========================================================
function addGithubWorker({ token, login = '', repo = '', replacePrimary = false }) {
  const clean = String(token || '').trim();
  if (!clean) return null;
  const id = workerIdForToken(clean);
  const repoName = String(repo || getSettings().githubRepo || config.github?.repoName || 'flutterforge-builds').trim();

  if (replacePrimary && runtimeWorkers.length > 0) {
    // Replace index 0 unless same token already exists
    const existingIdx = runtimeWorkers.findIndex((w) => w.id === id);
    if (existingIdx > 0) runtimeWorkers.splice(existingIdx, 1);
    if (existingIdx === 0) {
      runtimeWorkers[0] = { ...runtimeWorkers[0], token: clean, login: login || runtimeWorkers[0].login, repo: repoName, healthy: true };
      return runtimeWorkers[0];
    }
    const item = { id, token: clean, login, repo: repoName, healthy: true, addedAt: new Date().toISOString() };
    runtimeWorkers[0] = item;
    return item;
  }

  const existing = runtimeWorkers.find((w) => w.id === id);
  if (existing) {
    existing.login = login || existing.login;
    existing.repo = repoName;
    existing.healthy = true;
    return existing;
  }

  const worker = {
    id,
    token: clean,
    login,
    repo: repoName,
    healthy: true,
    addedAt: new Date().toISOString()
  };
  runtimeWorkers.push(worker);
  return worker;
}

function removeGithubWorker(identifier) {
  const key = String(identifier || '').trim();
  if (!key) return null;
  let idx = -1;
  if (/^\d+$/.test(key)) {
    idx = Number(key) - 1;
  } else {
    idx = runtimeWorkers.findIndex((w) => w.id === key || (w.login && w.login.toLowerCase() === key.toLowerCase()));
  }
  if (idx < 0 || idx >= runtimeWorkers.length) return null;
  const [removed] = runtimeWorkers.splice(idx, 1);
  return removed;
}

function getGithubWorkers() {
  return runtimeWorkers.map((w, idx) => ({
    index: idx + 1,
    id: w.id,
    token: w.token,
    login: w.login,
    repo: w.repo || getSettings().githubRepo || config.github?.repoName || 'flutterforge-builds',
    healthy: w.healthy !== false,
    addedAt: w.addedAt
  }));
}

function updateWorkerMeta(id, patch = {}) {
  const w = runtimeWorkers.find((item) => item.id === id);
  if (!w) return null;
  Object.assign(w, patch);
  return w;
}

function setRuntimeGithubToken(token, login = '') {
  return addGithubWorker({ token, login, replacePrimary: true });
}

function getGithubToken() {
  return runtimeWorkers[0]?.token || '';
}

module.exports = {
  getOwners,
  isAdditionalOwner,
  addOwner,
  removeOwner,
  touchUser,
  getUserAccount,
  recordBuildResult,
  getAllUsers,
  getGlobalBuildStats,
  saveBuildHistory,
  getBuildHistory,
  getBuildById,
  getSettings,
  updateSettings,
  getNotifyChannelId,
  addGithubWorker,
  removeGithubWorker,
  getGithubWorkers,
  updateWorkerMeta,
  setRuntimeGithubToken,
  getGithubToken
};
