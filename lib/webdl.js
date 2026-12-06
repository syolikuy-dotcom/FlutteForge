// =====================================================================
// WEB DOWNLOADER OTOMATIS (v3)
// Bot membuka situs downloader (fastdl.app, spotdown.org, ssstik.io) dengan
// browser tanpa tampilan, menempel link, menekan tombol, lalu mengambil file.
// Tidak butuh API. Engine ini GENERIK: mencari kolom input, menekan tombol
// download, mengabaikan popup iklan, dan mengambil link file yang MUNCUL BARU.
// =====================================================================
const fs = require('fs');
const config = require('../config');

const MB = 1024 * 1024;
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const W = () => (config.tools && config.tools.web) || {};

class WebError extends Error {}

const MEDIA_EXT = /\.(mp4|mov|webm|mp3|m4a|jpg|jpeg|png|webp)(\?|#|$)/i;
const DL_TEXT = /download|unduh|simpan|save|get link|mp4|mp3|\bhd\b|video|audio|without watermark|no watermark|tanpa/i;
const BAD_HREF = /facebook\.com|twitter\.com|x\.com\/intent|whatsapp|t\.me|telegram\.me|linkedin|pinterest|play\.google|apps\.apple|ko-fi|paypal|mailto:|javascript:|\/privacy|\/terms|\/contact/i;
const AD_HOSTS = /doubleclick|googlesyndication|googleadservices|adsterra|popads|propeller|exoclick|adnxs|taboola|outbrain|popcash|hilltopads|clickadu|monetag/i;

let pw;
function loadPlaywright() {
  if (pw !== undefined) return pw;
  try { pw = require('playwright'); } catch (_) {
    try { pw = require('playwright-core'); } catch (__) { pw = null; }
  }
  return pw;
}

// -------------------------------------------------- browser & antrian
let browser = null;
let launching = null;
let lastUse = 0;
let running = 0;
const waiters = [];

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  if (launching) return launching;
  const lib = loadPlaywright();
  if (!lib) throw new WebError('Browser otomatis belum terpasang. Jalankan: npm i playwright-core lalu npx playwright install chromium');
  launching = lib.chromium.launch({
    headless: true,
    ...(W().executablePath ? { executablePath: W().executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions',
      '--mute-audio', '--no-first-run', '--disable-background-networking']
  }).then((b) => {
    browser = b;
    b.on('disconnected', () => { browser = null; });
    return b;
  }).catch((error) => {
    throw new WebError('Browser gagal dijalankan: ' + String(error.message || error).split('\n')[0].slice(0, 140));
  }).finally(() => { launching = null; });
  return launching;
}

const idleTimer = setInterval(() => {
  const idle = Number(W().idleCloseSec || 120) * 1000;
  if (browser && running === 0 && Date.now() - lastUse > idle) {
    browser.close().catch(() => {});
    browser = null;
  }
}, 30 * 1000);
idleTimer.unref();

async function withSlot(fn) {
  const max = Number(W().maxConcurrent || 1);
  if (running >= max) await new Promise((r) => waiters.push(r));
  running += 1;
  lastUse = Date.now();
  try { return await fn(); } finally {
    running -= 1;
    lastUse = Date.now();
    const next = waiters.shift();
    if (next) next();
  }
}

// ------------------------------------------------------------ helper DOM
async function findInput(page) {
  const loc = page.locator('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]), textarea');
  const count = Math.min(await loc.count(), 12);
  let fallback = null;
  for (let i = 0; i < count; i += 1) {
    const el = loc.nth(i);
    if (!(await el.isVisible().catch(() => false)) || !(await el.isEnabled().catch(() => false))) continue;
    const hint = [await el.getAttribute('placeholder'), await el.getAttribute('name'), await el.getAttribute('id')].join(' ');
    if (/url|link|paste|tempel|spotify|instagram|tiktok|search|cari|http/i.test(hint)) return el;
    if (!fallback) fallback = el;
  }
  return fallback;
}

async function hasCaptcha(page) {
  const n = await page.locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"], .cf-turnstile, .g-recaptcha, .h-captcha').count().catch(() => 0);
  const title = await page.title().catch(() => '');
  return n > 0 || /just a moment|attention required|verify you are human/i.test(title);
}

async function scanLinks(page) {
  return page.evaluate(() => {
    const out = [];
    document.querySelectorAll('a[href]').forEach((a) => {
      const r = a.getBoundingClientRect();
      out.push({ href: a.href, text: (a.innerText || a.title || a.getAttribute('aria-label') || '').trim().slice(0, 80), dl: a.hasAttribute('download'), vis: r.width > 0 && r.height > 0 });
    });
    document.querySelectorAll('video[src],audio[src],source[src]').forEach((e) => out.push({ href: e.src, text: 'media', dl: false, vis: true }));
    return out;
  }).catch(() => []);
}

async function clickSubmit(page, input) {
  const byType = page.locator('button[type=submit], input[type=submit]').first();
  if (await byType.count() && await byType.isVisible().catch(() => false)) {
    await byType.click({ timeout: 5000 }).catch(() => {});
    return true;
  }
  const byName = page.getByRole('button', { name: /download|unduh|get|submit|search|simpan|go|cari|convert/i }).first();
  if (await byName.count() && await byName.isVisible().catch(() => false)) {
    await byName.click({ timeout: 5000 }).catch(() => {});
    return true;
  }
  await input.press('Enter').catch(() => {});
  return false;
}

function score(c, kind, wantHd) {
  let s = 0;
  const t = `${c.text} ${c.href}`;
  if (c.dl) s += 3;
  if (MEDIA_EXT.test(c.href)) s += 3;
  if (DL_TEXT.test(c.text)) s += 1;
  if (c.vis) s += 1;
  const isAudioText = /mp3|audio|music|musik|lagu/i.test(t);
  if (kind === 'spotify') s += isAudioText || /\.(mp3|m4a)(\?|$)/i.test(c.href) ? 3 : 0;
  else if (isAudioText) s -= 4;
  if (kind !== 'spotify' && /\.(mp4|mov|webm)(\?|$)/i.test(c.href)) s += 2;
  if (kind === 'tiktok' && /without watermark|no watermark|tanpa/i.test(c.text)) s += 2;
  if (kind === 'tiktok' && /with watermark|dengan watermark/i.test(c.text)) s -= 3;
  if (wantHd && /hd|1080|720/i.test(c.text)) s += 2;
  return s;
}

function filenameFromDisposition(header) {
  const m = String(header || '').match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (!m) return '';
  try { return decodeURIComponent(m[1]).replace(/\.[a-z0-9]{2,4}$/i, ''); } catch (_) { return m[1].replace(/\.[a-z0-9]{2,4}$/i, ''); }
}

function extOf(contentType, url, fallback) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mp4')) return 'mp4';
  if (ct.includes('webm')) return 'webm';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'mp3';
  if (ct.includes('audio/mp4') || ct.includes('aac')) return 'm4a';
  if (ct.includes('jpeg')) return 'jpg';
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  const m = String(url).match(/\.(mp4|mov|webm|mp3|m4a|jpg|jpeg|png|webp)(\?|#|$)/i);
  return m ? m[1].toLowerCase() : fallback;
}

// ------------------------------------------------------------- inti proses
// site: URL situs downloader, link: link yang ditempel, kind: tiktok|instagram|spotify
async function fetchFromSite({ site, link, kind, wantHd = false, tmpPath, maxBytes = 50 * MB }) {
  if (!site) throw new WebError(`Alamat situs ${kind} belum diisi di config.js (tools.web.sites)`);
  if (W().enabled === false) throw new WebError('Web downloader dimatikan di config.js (tools.web.enabled)');

  return withSlot(async () => {
    const b = await getBrowser();
    const context = await b.newContext({
      userAgent: UA,
      viewport: { width: 412, height: 915 },
      acceptDownloads: true,
      locale: 'en-US'
    });
    const downloads = [];
    try {
      await context.route('**/*', (route) => {
        const req = route.request();
        const type = req.resourceType();
        if (type === 'image' || type === 'font' || type === 'media' || AD_HOSTS.test(req.url())) return route.abort();
        return route.continue();
      });
      const onDownload = (d) => downloads.push(d);
      const page = await context.newPage();
      page.on('download', onDownload);
      context.on('page', (popup) => {
        if (popup === page) return;
        popup.on('download', onDownload);
        setTimeout(() => popup.close().catch(() => {}), 4000); // tutup popup iklan
      });
      const startedAt = Date.now();
      const deadline = startedAt + Number(W().timeoutSec || 90) * 1000;

      await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {
        throw new WebError('Situs downloader tidak bisa dibuka');
      });
      await page.waitForTimeout(1500);
      if (/just a moment|attention required/i.test(await page.title().catch(() => ''))) {
        throw new WebError('Situs memakai proteksi Cloudflare, tidak bisa diakses otomatis');
      }

      const input = await findInput(page);
      if (!input) throw new WebError('Kolom input link tidak ditemukan di situs (tampilan situs mungkin berubah)');

      const baseline = new Set((await scanLinks(page)).map((l) => l.href));
      await input.click({ timeout: 5000 }).catch(() => {});
      await input.fill(link).catch(async () => { await input.type(link, { delay: 5 }); });
      await clickSubmit(page, input);

      const clicked = new Set();
      let pressedEnter = false;
      let firstSeenAt = 0;
      let lastLinks = [];

      while (Date.now() < deadline) {
        await page.waitForTimeout(1500);

        // 1) file yang langsung terunduh oleh browser
        if (downloads.length) {
          const d = downloads[0];
          const file = tmpPath(extOf('', d.suggestedFilename(), 'bin'));
          await d.saveAs(file);
          if (fs.statSync(file).size > maxBytes) { fs.unlinkSync(file); throw new WebError('File melebihi batas 50MB Telegram'); }
          return { file, title: String(d.suggestedFilename() || '').replace(/\.[a-z0-9]{2,4}$/i, ''), via: 'web-download' };
        }

        // 2) link baru yang muncul setelah submit
        const pageUrl = page.url().split('#')[0];
        const fresh = (await scanLinks(page)).filter((l) => /^https?:/i.test(l.href)
          && !baseline.has(l.href) && l.href.split('#')[0] !== pageUrl && !BAD_HREF.test(l.href)
          && (MEDIA_EXT.test(l.href) || l.dl || DL_TEXT.test(l.text)));
        lastLinks = fresh;

        if (fresh.length) {
          if (!firstSeenAt) { firstSeenAt = Date.now(); continue; }   // tunggu 1 siklus agar semua opsi muncul
          const ranked = [...fresh].sort((a, b) => score(b, kind, wantHd) - score(a, kind, wantHd));
          for (const cand of ranked.slice(0, 6)) {
            const got = await tryFetch(context, cand.href, site, maxBytes, tmpPath);
            if (got) return { ...got, title: got.title || '', via: 'web' };
          }
        }

        // 3) belum ada hasil: coba Enter sekali, lalu klik tombol "Get Link/Download" baru
        if (!pressedEnter && Date.now() - startedAt > 6000) {
          pressedEnter = true;
          await input.press('Enter').catch(() => {});
        }
        const btns = page.getByRole('button', { name: /get link|download|unduh|save/i });
        const n = Math.min(await btns.count().catch(() => 0), 8);
        for (let i = 0; i < n; i += 1) {
          const btn = btns.nth(i);
          const label = `${i}:${await btn.innerText().catch(() => '')}`;
          if (clicked.has(label) || !(await btn.isVisible().catch(() => false))) continue;
          clicked.add(label);
          await btn.click({ timeout: 3000 }).catch(() => {});
          break;
        }
        if (clicked.size > 5 && !fresh.length && await hasCaptcha(page)) break;
      }

      if (await hasCaptcha(page)) throw new WebError('Situs meminta captcha, tidak bisa diproses otomatis');
      throw new WebError(lastLinks.length ? 'Link file ditemukan tetapi tidak bisa diunduh' : 'Situs tidak mengembalikan hasil (link salah / situs berubah / situs memblokir bot)');
    } finally {
      await context.close().catch(() => {});
    }
  });
}

async function tryFetch(context, href, referer, maxBytes, tmpPath) {
  try {
    const res = await context.request.get(href, { headers: { referer }, timeout: 60000, maxRedirects: 5 });
    if (!res.ok()) return null;
    const headers = res.headers();
    const ct = headers['content-type'] || '';
    if (/text\/html|application\/json/i.test(ct)) return null;
    const len = Number(headers['content-length'] || 0);
    if (len > maxBytes) throw new WebError('File melebihi batas 50MB Telegram');
    const body = await res.body();
    if (body.length > maxBytes) throw new WebError('File melebihi batas 50MB Telegram');
    if (body.length < 2048) return null; // terlalu kecil: kemungkinan halaman error
    const file = tmpPath(extOf(ct, href, 'bin'));
    fs.writeFileSync(file, body);
    return { file, contentType: ct, size: body.length, title: filenameFromDisposition(headers['content-disposition']) };
  } catch (error) {
    if (error instanceof WebError) throw error;
    return null;
  }
}

module.exports = { fetchFromSite, WebError };
