'use strict';
// =====================================================================
// POOL 5 SERVER PTERODACTYL
// Setiap server punya domain, PLTA (Application API), dan PLTC (Client API)
// sendiri di config.js -> servers[]. Status ON/OFF = enabled (owner bisa ubah
// lewat /listcadp) + data terisi + panel bisa diakses (cek cepat, di-cache).
// Pemilihan server aktif memakai AsyncLocalStorage supaya seluruh alur
// pembuatan panel (user, egg, allocation, login) memakai server yang dipilih.
// =====================================================================
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('../config');

const COUNT = 5;
const STATE_FILE = path.join(__dirname, '..', 'database', 'servers.json');
const HEALTH_TTL_MS = 60 * 1000;
const HEALTH_TIMEOUT_MS = 8000;
const PLACEHOLDER = /KAMU|ISI_|APPLICATION_API_KEY|DOMAIN-PTERODACTYL/i;
const als = new AsyncLocalStorage();
const healthCache = new Map();

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (_) { return {}; }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function cleanDomain(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function clampIndex(index) {
  const n = Number(index);
  return Number.isInteger(n) && n >= 1 && n <= COUNT ? n : null;
}

function describe(index) {
  const list = Array.isArray(config.servers) ? config.servers : [];
  const raw = list[index - 1] || {};
  const domain = cleanDomain(raw.domain);
  const plta = String(raw.plta || '').trim();
  const pltc = String(raw.pltc || '').trim();
  const override = readState().enabled?.[index];
  const configured = Boolean(domain) && !PLACEHOLDER.test(domain) && /^https?:\/\//i.test(domain)
    && /^ptla_/i.test(plta) && !PLACEHOLDER.test(plta);
  return {
    index,
    name: `SERVER ${index}`,
    domain,
    plta,
    pltc,
    loc: String(raw.loc || '1'),
    nest: String(raw.nest || '5'),
    egg: String(raw.egg || '15'),
    configured,
    enabled: typeof override === 'boolean' ? override : raw.enabled !== false
  };
}

function list() {
  return Array.from({ length: COUNT }, (_, i) => describe(i + 1));
}

// Server yang sedang dipakai alur saat ini; tanpa pilihan, pakai server ON pertama.
function current() {
  const index = clampIndex(als.getStore()?.index);
  if (index) return describe(index);
  return list().find((s) => s.configured && s.enabled) || describe(1);
}

function withServer(index, fn) {
  const n = clampIndex(index);
  return n ? als.run({ index: n }, fn) : fn();
}

function headersFor(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'Application/vnd.pterodactyl.v1+json',
    'Content-Type': 'application/json'
  };
}

async function request(endpoint, options = {}) {
  const { serverIndex, ...fetchOptions } = options;
  const server = clampIndex(serverIndex) ? describe(clampIndex(serverIndex)) : current();
  const label = server.name;
  const domain = server.domain;
  const apiKey = server.plta;

  if (!domain || PLACEHOLDER.test(domain)) {
    throw new Error(`Domain ${label} belum diisi dengan URL panel yang benar di config.js`);
  }
  if (!/^https?:\/\//i.test(domain)) {
    throw new Error(`Domain ${label} harus diawali http:// atau https://`);
  }
  if (/[\/]api(?:\/|$)/i.test(domain)) {
    throw new Error(`Domain ${label} salah. Isi URL utama panel saja, jangan tambahkan /api atau /api/application`);
  }
  if (!apiKey || PLACEHOLDER.test(apiKey)) {
    throw new Error(`PLTA ${label} belum diisi. Gunakan Application API Key Pterodactyl (diawali ptla_)`);
  }
  if (!/^ptla_/i.test(apiKey)) {
    throw new Error(`PLTA ${label} salah. Endpoint /api/application butuh Application API Key (ptla_), bukan PLTC (ptlc_)`);
  }

  const response = await fetch(`${domain}${endpoint}`, {
    ...fetchOptions,
    headers: { ...headersFor(apiKey), ...(fetchOptions.headers || {}) }
  });

  if (response.status === 204) return {};

  const raw = await response.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch (_) {
    data = { raw };
  }

  if (!response.ok) {
    const detail = data?.errors?.[0]?.detail || data?.errors?.[0]?.code || data?.message || raw || 'Request gagal';
    if (response.status === 401 || response.status === 403 || /unauthorized|forbidden/i.test(String(detail))) {
      throw new Error(`Pterodactyl ${label} menolak PLTA (HTTP ${response.status}). Pastikan Application API Key ptla_ masih aktif. Endpoint: ${endpoint}`);
    }
    throw new Error(`Pterodactyl ${label} HTTP ${response.status}: ${detail}`);
  }

  return data;
}

async function isReachable(index) {
  const cached = healthCache.get(index);
  if (cached && Date.now() - cached.ts < HEALTH_TTL_MS) return cached.ok;
  let ok = false;
  try {
    await request('/api/application/servers?per_page=1&page=1', {
      serverIndex: index,
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    });
    ok = true;
  } catch (_) {
    ok = false;
  }
  healthCache.set(index, { ts: Date.now(), ok });
  return ok;
}

async function status(index, { force = false } = {}) {
  const s = describe(index);
  if (!s.enabled) return { ...s, on: false, reason: 'dimatikan owner' };
  if (!s.configured) return { ...s, on: false, reason: 'belum dikonfigurasi' };
  if (force) healthCache.delete(index);
  const ok = await isReachable(index);
  return { ...s, on: ok, reason: ok ? 'online' : 'tidak bisa diakses' };
}

function statusAll(opts) {
  return Promise.all(Array.from({ length: COUNT }, (_, i) => status(i + 1, opts)));
}

function setEnabled(index, value) {
  const n = clampIndex(index);
  if (!n) throw new Error('Nomor server harus 1 sampai 5');
  const state = readState();
  state.enabled = { ...(state.enabled || {}), [n]: Boolean(value) };
  writeState(state);
  healthCache.delete(n);
  return describe(n);
}

module.exports = { COUNT, list, describe, current, withServer, request, status, statusAll, setEnabled, clampIndex };
