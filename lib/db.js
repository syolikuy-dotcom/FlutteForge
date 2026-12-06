const fs = require('fs');
const path = require('path');
const config = require('../config');

const DB_DIR = path.join(__dirname, '..', 'database');
const RESELLER_FILE = path.join(DB_DIR, 'reseller.json');
const LIMIT_FILE = path.join(DB_DIR, 'limit.json');
const SELLER_FILE = path.join(DB_DIR, 'seller.json');
const OWNER_FILE = path.join(DB_DIR, 'owner.json');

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
  } catch (error) {
    fs.writeFileSync(filePath, JSON.stringify(defaultValue, null, 2));
    return defaultValue;
  }
}

function writeJson(filePath, data) {
  ensureDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function getResellers() {
  const db = readJson(RESELLER_FILE, { users: [] });
  return Array.isArray(db.users) ? db.users : [];
}

function isReseller(userId) {
  return getResellers().includes(String(userId));
}

function addReseller(userId) {
  const db = readJson(RESELLER_FILE, { users: [] });
  const id = String(userId);
  if (!db.users.includes(id)) db.users.push(id);
  writeJson(RESELLER_FILE, db);
  return db.users;
}

function removeReseller(userId) {
  const db = readJson(RESELLER_FILE, { users: [] });
  db.users = db.users.filter((id) => id !== String(userId));
  writeJson(RESELLER_FILE, db);
  return db.users;
}

function getLimitDb() {
  const db = readJson(LIMIT_FILE, { users: {} });
  if (!db.users || typeof db.users !== 'object') db.users = {};
  return db;
}

function getUserLimit(userId) {
  const id = String(userId);
  const db = getLimitDb();

  if (!db.users[id]) {
    db.users[id] = {
      limit: config.defaultLimit,
      used: 0,
      updatedAt: new Date().toISOString()
    };
    writeJson(LIMIT_FILE, db);
  }

  return db.users[id];
}

function setUserLimit(userId, amount) {
  const id = String(userId);
  const db = getLimitDb();
  const current = getUserLimit(id);

  db.users[id] = {
    ...current,
    limit: Number(amount),
    updatedAt: new Date().toISOString()
  };

  writeJson(LIMIT_FILE, db);
  return db.users[id];
}

function addUserLimit(userId, amount) {
  const id = String(userId);
  const db = getLimitDb();
  const current = getUserLimit(id);

  db.users[id] = {
    ...current,
    limit: Number(current.limit) + Number(amount),
    updatedAt: new Date().toISOString()
  };

  writeJson(LIMIT_FILE, db);
  return db.users[id];
}

function useLimit(userId, amount = 1) {
  const id = String(userId);
  const db = getLimitDb();
  const current = getUserLimit(id);

  if (current.used + amount > current.limit) {
    return { ok: false, data: current };
  }

  db.users[id] = {
    ...current,
    used: current.used + amount,
    updatedAt: new Date().toISOString()
  };

  writeJson(LIMIT_FILE, db);
  return { ok: true, data: db.users[id] };
}

function resetUserUsage(userId) {
  const id = String(userId);
  const db = getLimitDb();
  const current = getUserLimit(id);

  db.users[id] = {
    ...current,
    used: 0,
    updatedAt: new Date().toISOString()
  };

  writeJson(LIMIT_FILE, db);
  return db.users[id];
}

function getAllLimits() {
  const db = getLimitDb();
  return db.users;
}

function normalizeSellerUsers(users) {
  if (!users) return {};
  if (Array.isArray(users)) {
    const mapped = {};
    for (const item of users) {
      if (!item) continue;
      const id = String(item.userId || item.id || '').trim();
      if (!id) continue;
      mapped[id] = {
        userId: id,
        days: Number(item.days || 0) || 0,
        addedBy: item.addedBy ? String(item.addedBy) : null,
        addedAt: item.addedAt || new Date().toISOString(),
        expiresAt: item.expiresAt || null
      };
    }
    return mapped;
  }
  if (typeof users !== 'object') return {};
  return users;
}

function getSellerDb() {
  const db = readJson(SELLER_FILE, { users: {} });
  db.users = normalizeSellerUsers(db.users);
  writeJson(SELLER_FILE, db);
  return db;
}

function cleanupExpiredSellers() {
  const db = getSellerDb();
  const now = Date.now();
  let changed = false;

  for (const [id, data] of Object.entries(db.users)) {
    const expiresAt = data?.expiresAt ? new Date(data.expiresAt).getTime() : 0;
    if (expiresAt && Number.isFinite(expiresAt) && expiresAt < now) {
      delete db.users[id];
      changed = true;
    }
  }

  if (changed) writeJson(SELLER_FILE, db);
  return db;
}

function getAllSellers() {
  return cleanupExpiredSellers().users;
}

function getSeller(userId) {
  const id = String(userId);
  const users = getAllSellers();
  if (users[id]) return users[id];

  const raw = readJson(SELLER_FILE, { users: {} });
  const normalized = normalizeSellerUsers(raw.users);
  if (normalized[id]) {
    raw.users = normalized;
    writeJson(SELLER_FILE, raw);
    return normalized[id];
  }

  return null;
}

function isSeller(userId) {
  return Boolean(getSeller(userId));
}

function addSeller(userId, days = 30, addedBy = null) {
  const db = getSellerDb();
  const id = String(userId);
  const safeDays = Math.max(1, Number(days) || 30);
  const now = new Date();
  const current = db.users[id] && db.users[id].expiresAt ? new Date(db.users[id].expiresAt) : null;
  const baseDate = current && current.getTime() > now.getTime() ? current : now;
  const expiresAt = new Date(baseDate.getTime() + safeDays * 24 * 60 * 60 * 1000);

  db.users[id] = {
    userId: id,
    days: safeDays,
    addedBy: addedBy ? String(addedBy) : null,
    addedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString()
  };

  writeJson(SELLER_FILE, db);
  return getSeller(id) || db.users[id];
}

function removeSeller(userId) {
  const db = getSellerDb();
  const id = String(userId);
  const existed = Boolean(db.users[id]);
  delete db.users[id];
  writeJson(SELLER_FILE, db);
  return existed;
}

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

module.exports = {
  getResellers,
  isReseller,
  addReseller,
  removeReseller,
  getUserLimit,
  setUserLimit,
  addUserLimit,
  useLimit,
  resetUserUsage,
  getAllLimits,
  getAllSellers,
  getSeller,
  isSeller,
  addSeller,
  removeSeller,
  getOwners,
  isAdditionalOwner,
  addOwner,
  removeOwner
};
