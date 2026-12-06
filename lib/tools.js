// =====================================================================
// TOOLS ENGINE (v3)
// downtt / downig / downspoty / hd / hdvideo / downtthd
// Semua endpoint provider bisa diatur di config.js -> tools
// =====================================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('../config');
const webdl = require('./webdl');

const execFileP = promisify(execFile);
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

class ToolError extends Error {}

const T = () => config.tools || {};
const MB = 1024 * 1024;

// ---------------------------------------------------------------- util
function tmpPath(ext = 'bin') {
  const dir = path.join(os.tmpdir(), 'tzuya-tools');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
}

function cleanup(...files) {
  for (const f of files.flat()) {
    if (f) fs.promises.unlink(f).catch(() => {});
  }
}

function extractUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s<>"']+/i);
  return m ? m[0].replace(/[),.;]+$/, '') : null;
}

const HOSTS = {
  tiktok: /(^|\.)(tiktok\.com|tiktokv\.com|tiktokcdn\.com)$/i,
  instagram: /(^|\.)(instagram\.com|instagr\.am)$/i,
  spotify: /(^|\.)(spotify\.com|spotify\.link)$/i
};

function validateUrl(kind, url) {
  try {
    const host = new URL(url).hostname;
    return HOSTS[kind].test(host);
  } catch (_) { return false; }
}

async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 45000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers: { 'user-agent': UA, ...headers }, body, signal: controller.signal });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (_) { json = null; }
    if (!res.ok && !json) throw new ToolError(`Provider membalas HTTP ${res.status}`);
    if (!json) throw new ToolError('Provider membalas data yang tidak valid');
    return json;
  } catch (error) {
    if (error.name === 'AbortError') throw new ToolError('Provider terlalu lama merespons');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function download(url, { headers = {}, maxBytes = 49 * MB, ext = 'bin', timeoutMs = 120000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const file = tmpPath(ext);
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA, ...headers }, signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new ToolError(`Gagal mengunduh file (HTTP ${res.status})`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len && len > maxBytes) throw new ToolError(`File terlalu besar (${(len / MB).toFixed(1)}MB, batas ${Math.floor(maxBytes / MB)}MB)`);
    const out = fs.createWriteStream(file);
    let size = 0;
    try {
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > maxBytes) throw new ToolError(`File terlalu besar (batas ${Math.floor(maxBytes / MB)}MB)`);
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      }
    } finally {
      await new Promise((r) => out.end(r));
    }
    return { file, size, contentType: res.headers.get('content-type') || '' };
  } catch (error) {
    cleanup(file);
    if (error.name === 'AbortError') throw new ToolError('Download terlalu lama, coba lagi');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------- generic JSON url picker
const PREFER_KEYS = ['nowm', 'no_watermark', 'nowatermark', 'hdplay', 'hd', 'play', 'video', 'video_url', 'videoUrl',
  'download', 'download_url', 'downloadUrl', 'audio', 'audio_url', 'mp3', 'url', 'link', 'src', 'result', 'data', 'medias', 'media'];
const SKIP_KEYS = /thumb|cover|avatar|poster|icon|preview|profile|origin_cover|dynamic/i;

function pickUrl(node, depth = 0) {
  if (depth > 6 || node == null) return null;
  if (typeof node === 'string') return /^https?:\/\//i.test(node) ? node : null;
  if (Array.isArray(node)) {
    for (const item of node) { const r = pickUrl(item, depth + 1); if (r) return r; }
    return null;
  }
  if (typeof node === 'object') {
    const keys = Object.keys(node);
    const ordered = [
      ...PREFER_KEYS.filter((k) => keys.includes(k)),
      ...keys.filter((k) => !PREFER_KEYS.includes(k))
    ];
    for (const k of ordered) {
      if (SKIP_KEYS.test(k)) continue;
      const r = pickUrl(node[k], depth + 1);
      if (r) return r;
    }
  }
  return null;
}

function findText(node, keys, depth = 0) {
  if (depth > 5 || node == null) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (typeof item === 'string' && keys.includes('artists')) return item;
      const r = findText(item, keys, depth + 1); if (r) return r;
    }
    return null;
  }
  if (typeof node === 'object') {
    for (const k of Object.keys(node)) {
      if (keys.includes(k)) {
        const v = node[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
        if (Array.isArray(v) && v[0]?.name) return String(v[0].name);
        if (v && typeof v === 'object' && typeof v.name === 'string') return v.name;
      }
    }
    for (const k of Object.keys(node)) {
      const r = findText(node[k], keys, depth + 1); if (r) return r;
    }
  }
  return null;
}

function absUrl(maybe, base) {
  try { return new URL(maybe, base).toString(); } catch (_) { return maybe; }
}

function extFromType(contentType, url, fallback) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('video/mp4')) return 'mp4';
  if (ct.includes('video/webm')) return 'webm';
  if (ct.includes('audio/mpeg')) return 'mp3';
  if (ct.includes('audio/mp4') || ct.includes('audio/aac')) return 'm4a';
  if (ct.includes('image/jpeg')) return 'jpg';
  if (ct.includes('image/png')) return 'png';
  if (ct.includes('image/webp')) return 'webp';
  const m = String(url || '').match(/\.(mp4|mov|webm|mp3|m4a|jpg|jpeg|png|webp)(?:\?|$)/i);
  return m ? m[1].toLowerCase() : fallback;
}

// ---------------------------------------------------------- cobalt (opsional)
async function cobalt(url, { audio = false } = {}) {
  const api = String(T().cobaltApi || '').trim();
  if (!api) return null;
  const key = String(T().cobaltApiKey || '').trim();
  const json = await fetchJson(api, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Api-Key ${key}` } : {})
    },
    body: JSON.stringify({ url, videoQuality: '1080', downloadMode: audio ? 'audio' : 'auto' })
  });
  if (json.status === 'error') throw new ToolError(`Cobalt: ${json.error?.code || 'gagal memproses link'}`);
  if (json.status === 'picker') {
    const first = (json.picker || []).find((p) => p.type === 'video') || json.picker?.[0];
    if (first?.url) return { url: first.url, title: json.filename };
  }
  if (json.url) return { url: json.url, title: json.filename };
  throw new ToolError('Cobalt tidak mengembalikan file');
}

async function templateProvider(template, url) {
  const t = String(template || '').trim();
  if (!t) return null;
  const finalUrl = t.includes('{url}') ? t.replace('{url}', encodeURIComponent(url)) : `${t}${t.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}`;
  const json = await fetchJson(finalUrl, { headers: T().providerHeaders || {} });
  const media = pickUrl(json);
  if (!media) throw new ToolError(json.message || json.msg || json.error || 'Provider tidak mengembalikan link file');
  return {
    url: media,
    title: findText(json, ['title', 'name', 'caption', 'desc']),
    artist: findText(json, ['artist', 'artists', 'author', 'performer'])
  };
}

// ------------------------------------------------- web downloader (browser)
function webEnabled(kind) {
  const w = T().web || {};
  return w.enabled !== false && Boolean(w.sites && w.sites[kind]);
}

async function viaWeb(kind, link, opts = {}) {
  try {
    return await webdl.fetchFromSite({
      site: T().web.sites[kind], link, kind, wantHd: Boolean(opts.hd), tmpPath, maxBytes: 50 * MB
    });
  } catch (error) {
    if (error instanceof webdl.WebError) throw new ToolError(error.message);
    throw error;
  }
}

// ------------------------------------------------------------------ TikTok
async function tiktokInfo(url) {
  const api = String(T().tiktokApi || 'https://www.tikwm.com/api/').trim();
  try {
    const json = await fetchJson(`${api}${api.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}&hd=1`);
    if (json.code !== 0 || !json.data) throw new ToolError(json.msg || 'Video TikTok tidak ditemukan');
    const d = json.data;
    if (!d.play && !d.hdplay) {
      throw new ToolError(Array.isArray(d.images) && d.images.length ? 'Link ini berisi slide foto, bukan video' : 'Video TikTok tidak ditemukan');
    }
    return {
      title: d.title || '',
      author: d.author?.unique_id || d.author?.nickname || '',
      sd: d.play ? absUrl(d.play, api) : null,
      hd: d.hdplay ? absUrl(d.hdplay, api) : null
    };
  } catch (error) {
    const alt = await cobalt(url).catch(() => null);
    if (alt) return { title: alt.title || '', author: '', sd: alt.url, hd: alt.url };
    throw error;
  }
}

async function downloadTiktok(url, { hd = false } = {}) {
  let info;
  try {
    info = await tiktokInfo(url);
  } catch (error) {
    if (!webEnabled('tiktok')) throw error;
    console.error('[TIKTOK API GAGAL, COBA WEB]', error.message || error);
    const got = await viaWeb('tiktok', url, { hd });
    return { file: got.file, size: got.size || fs.statSync(got.file).size, title: got.title || '', author: '', hdSource: false };
  }
  const media = hd ? (info.hd || info.sd) : (info.sd || info.hd);
  const dl = await download(media, { maxBytes: 200 * MB, ext: 'mp4', headers: { referer: 'https://www.tiktok.com/' } });
  return { file: dl.file, size: dl.size, title: info.title, author: info.author, hdSource: hd && Boolean(info.hd) };
}

// --------------------------------------------------------------- Instagram
async function downloadInstagram(url) {
  let found = null;
  try {
    found = (await cobalt(url).catch((e) => { if (!T().instagramApi && !webEnabled('instagram')) throw e; return null; }))
      || await templateProvider(T().instagramApi, url);
  } catch (error) {
    if (!webEnabled('instagram')) throw error;
  }
  if (!found) {
    if (!webEnabled('instagram')) throw new ToolError('Provider Instagram belum diatur. Isi tools.web.sites.instagram, tools.cobaltApi, atau tools.instagramApi di config.js');
    const got = await viaWeb('instagram', url);
    const size = got.size || fs.statSync(got.file).size;
    const ext = extFromType(got.contentType, got.file, 'mp4');
    return { file: got.file, size, title: got.title || '', isImage: /^(jpg|jpeg|png|webp)$/.test(ext) || /\.(jpg|jpeg|png|webp)$/i.test(got.file), ext };
  }
  const dl = await download(found.url, { ext: 'mp4', maxBytes: 200 * MB });
  const ext = extFromType(dl.contentType, found.url, 'mp4');
  return { file: dl.file, size: dl.size, title: found.title || '', isImage: /^(jpg|jpeg|png|webp)$/.test(ext), ext };
}

// ----------------------------------------------------------------- Spotify
async function downloadSpotify(url) {
  let found = null;
  try {
    found = await templateProvider(T().spotifyApi, url);
  } catch (error) {
    if (!webEnabled('spotify')) throw error;
  }
  if (!found) {
    if (!webEnabled('spotify')) throw new ToolError('Provider Spotify belum diatur. Isi tools.web.sites.spotify atau tools.spotifyApi di config.js');
    const got = await viaWeb('spotify', url);
    const name = String(got.title || '').trim();
    const split = name.split(/\s+-\s+/);
    return {
      file: got.file,
      size: got.size || fs.statSync(got.file).size,
      title: split.length > 1 ? split.slice(1).join(' - ') : (name || 'Spotify Track'),
      artist: split.length > 1 ? split[0] : ''
    };
  }
  const dl = await download(found.url, { ext: 'mp3', maxBytes: 100 * MB });
  return { file: dl.file, size: dl.size, title: found.title || 'Spotify Track', artist: found.artist || '' };
}

// ------------------------------------------------------------------ ffmpeg
let running = 0;
const waiters = [];
async function withSlot(fn) {
  const max = Number(T().maxFfmpeg || 2);
  if (running >= max) await new Promise((r) => waiters.push(r));
  running += 1;
  try { return await fn(); } finally {
    running -= 1;
    const next = waiters.shift();
    if (next) next();
  }
}

async function ffmpeg(args, timeoutMs) {
  return withSlot(async () => {
    try {
      await execFileP('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 10 * MB });
    } catch (error) {
      if (error.code === 'ENOENT') throw new ToolError('ffmpeg belum terpasang di server (apt install ffmpeg)');
      if (error.killed) throw new ToolError('Proses terlalu lama dan dihentikan');
      throw new ToolError('Proses ffmpeg gagal: ' + String(error.stderr || error.message).slice(0, 160));
    }
  });
}

async function probe(file) {
  try {
    const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,r_frame_rate,avg_frame_rate:format=duration', '-of', 'json', file], { timeout: 20000 });
    const j = JSON.parse(stdout);
    const s = j.streams?.[0] || {};
    const frac = (v) => { const [a, b] = String(v || '0/1').split('/').map(Number); return b ? a / b : a || 0; };
    return {
      width: s.width || 0,
      height: s.height || 0,
      fps: frac(s.avg_frame_rate) || frac(s.r_frame_rate),
      duration: Number(j.format?.duration || 0)
    };
  } catch (_) { return null; }
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// ---- foto HD
async function enhancePhoto(input) {
  const cfg = T().hdPhoto || {};
  if (cfg.api) return providerUpload(cfg, input, 'jpg', 'image');

  const p = await probe(input);
  let filters = ['hqdn3d=1.5:1.5:3:3'];
  if (p?.width) {
    const target = Math.min(p.width * 2, Number(cfg.maxSide || 4096));
    const factor = Math.min(2, target / Math.max(p.width, p.height));
    if (factor > 1.05) filters.push(`scale=${even(p.width * factor)}:${even(p.height * factor)}:flags=lanczos`);
  } else {
    filters.push('scale=iw*2:ih*2:flags=lanczos');
  }
  filters.push('unsharp=5:5:0.9:5:5:0.0', 'eq=contrast=1.04:saturation=1.08');
  const out = tmpPath('jpg');
  await ffmpeg(['-i', input, '-vf', filters.join(','), '-frames:v', '1', '-q:v', '2', out], 120000);
  return { file: out, via: 'ffmpeg-local' };
}

// ---- video HD (dipakai /hdvideo dan /downtthd)
function videoArgs(input, output, p, { targetLong, fps, interpolation, crf }) {
  const f = ['hqdn3d=1.2:1.2:4:4'];
  if (p?.width && p?.height) {
    const factor = Math.min(2, targetLong / Math.max(p.width, p.height));
    if (factor > 1.05) f.push(`scale=${even(p.width * factor)}:${even(p.height * factor)}:flags=lanczos`);
  }
  if (!p || (p.fps && p.fps < fps - 1)) {
    f.push(interpolation === 'mci'
      ? `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:vsbmc=1`
      : `framerate=fps=${fps}`);
  }
  f.push('unsharp=5:5:0.7:5:5:0.0');
  return ['-i', input, '-vf', f.join(','), '-r', String(fps), '-c:v', 'libx264', '-preset', T().preset || 'veryfast',
    '-crf', String(crf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-threads', '2', output];
}

async function enhanceVideo(input, { maxOutBytes = 49 * MB, provider = 'hdVideo' } = {}) {
  const cfg = T()[provider === 'hdVideo' ? 'hdVideo' : 'downtthd'] || {};
  const apiCfg = T().hdVideo || {};
  if (provider === 'hdVideo' && apiCfg.api) return providerUpload(apiCfg, input, 'mp4', 'video');

  const p = await probe(input);
  const opts = {
    targetLong: Number(cfg.targetLong || 1920),
    fps: Number(cfg.fps || 60),
    interpolation: cfg.interpolation || 'blend',
    crf: Number(cfg.crf || 18)
  };
  const timeout = Number(cfg.timeoutSec || 600) * 1000;
  let out = tmpPath('mp4');
  await ffmpeg(videoArgs(input, out, p, opts), timeout);
  let size = fs.statSync(out).size;
  if (size > maxOutBytes) {
    cleanup(out);
    out = tmpPath('mp4');
    await ffmpeg(videoArgs(input, out, p, { ...opts, crf: 26 }), timeout);
    size = fs.statSync(out).size;
  }
  if (size > maxOutBytes) { cleanup(out); throw new ToolError('Hasil HD melebihi batas 50MB Telegram'); }
  return { file: out, via: 'ffmpeg-local', probe: p };
}

// Upload file ke provider AI eksternal (multipart). Respon: binary file atau JSON berisi url.
async function providerUpload(cfg, input, ext, kind) {
  const form = new FormData();
  form.append(cfg.field || (kind === 'image' ? 'image' : 'video'), new Blob([fs.readFileSync(input)]), `${kind}.${ext}`);
  for (const [k, v] of Object.entries(cfg.fields || {})) form.append(k, String(v));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(cfg.timeoutSec || 300) * 1000);
  try {
    const res = await fetch(cfg.api, { method: 'POST', headers: { 'user-agent': UA, ...(cfg.headers || {}) }, body: form, signal: controller.signal });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok) throw new ToolError(`Provider HD membalas HTTP ${res.status}`);
    const out = tmpPath(extFromType(ct, '', ext));
    if (/^(image|video)\//i.test(ct)) {
      fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
      return { file: out, via: 'provider-api' };
    }
    const json = await res.json().catch(() => null);
    const link = pickUrl(json);
    if (!link) throw new ToolError('Provider HD tidak mengembalikan file');
    const dl = await download(link, { ext, maxBytes: 100 * MB });
    return { file: dl.file, via: 'provider-api' };
  } catch (error) {
    if (error.name === 'AbortError') throw new ToolError('Provider HD terlalu lama merespons');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- /downtthd
async function downloadTiktokHd(url) {
  const base = await downloadTiktok(url, { hd: true });
  const cfg = T().downtthd || {};
  if (cfg.enhance === false) return { ...base, enhanced: false };
  try {
    const enhanced = await enhanceVideo(base.file, { provider: 'downtthd' });
    const p = enhanced.probe;
    cleanup(base.file);
    return { ...base, file: enhanced.file, size: fs.statSync(enhanced.file).size, enhanced: true, probe: p };
  } catch (error) {
    // Jika enhancement gagal, tetap kirim video HD asli dari TikTok.
    console.error('[DOWNTTHD ENHANCE]', error.message || error);
    if (base.size > 49 * MB) { cleanup(base.file); throw error; }
    return { ...base, enhanced: false };
  }
}

module.exports = {
  ToolError, extractUrl, validateUrl, download, cleanup, tmpPath, probe, pickUrl, findText,
  downloadTiktok, downloadTiktokHd, downloadInstagram, downloadSpotify, enhancePhoto, enhanceVideo
};
