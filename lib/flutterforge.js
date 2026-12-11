'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { Markup } = require('telegraf');
const config = require('../config');
const db = require('./db');
const rich = require('./rich');
const github = require('./github');
const normalizer = require('./normalizer');
const { createBuilder, makeProgressBar, formatBytes, formatWibTime } = require('./builder');

function register({
  bot,
  rgbCallback,
  isOwner,
  safeAnswer,
  renderCard,
  backToMenuKeyboard,
  ownerMenuKeyboard,
  getDisplayUsername,
  getOwnerIds = () => [String(config.ownerId)],
  trackMenuMsg = () => {}
}) {
  const builder = createBuilder({
    telegram: bot.telegram,
    rgbCallback,
    isOwner
  });

  // key: `${chatId}:${userId}` or `user:${userId}`
  const pendingInput = new Map();
  // Quick-upload cached file/URL metadata awaiting build mode selection
  const pendingFiles = new Map();
  // Per-user custom Flutter build flags & channel
  const userBuildOptions = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of pendingInput) if (v.expires < now) pendingInput.delete(k);
    for (const [k, v] of pendingFiles) if (v.expires < now) pendingFiles.delete(k);
  }, 60 * 1000).unref();

  function getBuildOptions(userId) {
    const cur = userBuildOptions.get(String(userId)) || {};
    const supported = config.build?.supportedChannels || ['stable', 'beta', 'master'];
    return {
      channel: supported.includes(cur.channel) ? cur.channel : 'stable',
      noTreeShakeIcons: Boolean(cur.noTreeShakeIcons),
      universalAbi: Boolean(cur.universalAbi),
      obfuscate: Boolean(cur.obfuscate),
      flavor: /^[a-zA-Z0-9_-]{1,32}$/.test(String(cur.flavor || '')) ? String(cur.flavor) : ''
    };
  }

  function setBuildOptions(userId, patch) {
    const next = { ...getBuildOptions(userId), ...patch };
    userBuildOptions.set(String(userId), next);
    return next;
  }

  function summarizeBuildOptions(userId) {
    const opts = getBuildOptions(userId);
    const flags = [];
    if (opts.channel !== 'stable') flags.push(`channel:${opts.channel}`);
    if (opts.noTreeShakeIcons) flags.push('--no-tree-shake-icons');
    flags.push(opts.universalAbi ? 'universal' : 'arm64-fast');
    if (opts.obfuscate) flags.push('obfuscate');
    if (opts.flavor) flags.push(`flavor:${opts.flavor}`);
    return flags.join(', ');
  }

  function formatUptimeReadable(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const remS = s % 60;
    if (d > 0) return `${d}h ${h}j ${m}m`;
    if (h > 0) return `${h}j ${m}m ${remS}d`;
    return `${m}m ${remS}d`;
  }

  function getDiskUsageSafe() {
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync('/');
        const total = Number(st.blocks) * Number(st.bsize);
        const free = Number(st.bavail || st.bfree) * Number(st.bsize);
        const used = Math.max(0, total - free);
        const pct = total > 0 ? Math.round((used / total) * 100) : 0;
        return { total, used, pct, text: `${formatBytes(used)} / ${formatBytes(total)} (${pct}%)` };
      }
    } catch (_) {}
    return null;
  }

  function clearPending(chatId, userId) {
    pendingInput.delete(`${chatId}:${userId}`);
    pendingInput.delete(`user:${userId}`);
    pendingFiles.delete(`${chatId}:${userId}`);
    pendingFiles.delete(`user:${userId}`);
  }

  function setPending(chatId, userId, data) {
    const payload = { ...data, expires: Date.now() + 15 * 60 * 1000 };
    pendingInput.set(`${chatId}:${userId}`, payload);
    pendingInput.set(`user:${userId}`, payload);
  }

  function getPending(chatId, userId) {
    const exact = pendingInput.get(`${chatId}:${userId}`);
    if (exact && exact.expires >= Date.now()) return exact;
    const byUser = pendingInput.get(`user:${userId}`);
    if (byUser && byUser.expires >= Date.now()) return byUser;
    pendingInput.delete(`${chatId}:${userId}`);
    pendingInput.delete(`user:${userId}`);
    return null;
  }

  function setPendingFile(chatId, userId, fileMeta) {
    const payload = { ...fileMeta, expires: Date.now() + 15 * 60 * 1000 };
    pendingFiles.set(`${chatId}:${userId}`, payload);
    pendingFiles.set(`user:${userId}`, payload);
  }

  function getPendingFile(chatId, userId) {
    const exact = pendingFiles.get(`${chatId}:${userId}`);
    if (exact && exact.expires >= Date.now()) return exact;
    const byUser = pendingFiles.get(`user:${userId}`);
    if (byUser && byUser.expires >= Date.now()) return byUser;
    pendingFiles.delete(`${chatId}:${userId}`);
    pendingFiles.delete(`user:${userId}`);
    return null;
  }

  function checkUploadSizeLimit(doc) {
    const maxUploadMb = Number(config.build?.maxUploadMb || 20);
    const maxUploadBytes = maxUploadMb * 1024 * 1024;
    if (doc?.file_size && doc.file_size > maxUploadBytes) {
      return maxUploadMb >= 1000
        ? `Ukuran file (${formatBytes(doc.file_size)}) melebihi batas maksimal 2 GB.`
        : `Ukuran file (${formatBytes(doc.file_size)}) melebihi batas upload langsung Telegram (${maxUploadMb} MB). Kirim via link GitHub / Google Drive / Direct ZIP URL.`;
    }
    return null;
  }

  async function downloadTelegramToTmp(ctx, fileId, ext = '.zip') {
    const link = await ctx.telegram.getFileLink(fileId);
    const res = await fetch(link.toString());
    if (!res.ok) throw new Error(`Gagal mengunduh file dari Telegram (${res.status})`);
    const tmpPath = path.join(os.tmpdir(), `ff-tg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    return tmpPath;
  }

  async function renderBuildTriggerError(ctx, err, existingMsgId = null, retryMode = null) {
    const rawMsg = String(err?.message || err || 'Gagal memproses proyek');
    const isBusy = rawMsg.startsWith('SERVER_BUSY:');
    const cleanMsg = isBusy ? rawMsg.slice('SERVER_BUSY:'.length) : rawMsg;
    const errHtml = isBusy
      ? `<h2>🚦 SERVER SEDANG PADAT</h2><blockquote>${rich.esc(cleanMsg)}\n\nBuild yang sedang aktif tidak terganggu. Silakan coba kembali beberapa menit lagi.</blockquote>`
      : `<h2>❌ GAGAL MEMPROSES PROYEK</h2><blockquote>${rich.esc(cleanMsg)}</blockquote>`;
    const kb = retryMode && !isBusy
      ? Markup.inlineKeyboard([[rgbCallback('🔄 Coba Lagi', `ff_mode_${retryMode}`, 'primary'), rgbCallback('🏠 Menu Utama', 'menu', 'success')]])
      : backToMenuKeyboard();

    const sent = await rich.replace(ctx.chat.id, existingMsgId, {
      richHtml: errHtml,
      keyboard: kb,
      replyTo: existingMsgId ? undefined : ctx.message?.message_id
    });
    if (sent?.message_id) trackMenuMsg(ctx.chat.id, sent.message_id);
    return sent;
  }

  async function downloadTelegramAndQueue(ctx, { fileId, fileName, replyToMessageId, existingMsgId = null, mode }) {
    const dlMsg = await rich.replace(ctx.chat.id, existingMsgId, {
      tg: `⏳ <b>Mengunduh file proyek...</b>`,
      forceTelegramHtml: true,
      replyTo: existingMsgId ? undefined : replyToMessageId
    });
    const statusMsgId = dlMsg?.message_id || existingMsgId;

    const ext = path.extname(String(fileName || '.zip')).toLowerCase() || '.zip';
    const tmpDownloadPath = await downloadTelegramToTmp(ctx, fileId, ext);
    try {
      return await builder.enqueueBuild({
        userId: ctx.from.id,
        username: getDisplayUsername(ctx),
        chatId: ctx.chat.id,
        replyToMessageId,
        existingMsgId: statusMsgId,
        mode,
        buildOptions: getBuildOptions(ctx.from.id),
        filePath: tmpDownloadPath,
        fileName
      });
    } finally {
      try { fs.rmSync(tmpDownloadPath, { force: true }); } catch (_) {}
    }
  }

  async function downloadTelegramAndInspect(ctx, { fileId, fileName, fileSize, replyToMessageId, existingMsgId = null }) {
    const ext = path.extname(String(fileName || '.zip')).toLowerCase() || '.zip';
    const tmpDownloadPath = await downloadTelegramToTmp(ctx, fileId, ext);
    let workDir = null;
    try {
      const prepared = normalizer.prepareProjectWorkspace({ filePath: tmpDownloadPath, fileName });
      workDir = prepared.workDir;
      const report = normalizer.inspectProject(prepared.projectDir);
      await renderProjectInspectCard(ctx, report, fileName, existingMsgId, {
        kind: 'file',
        fileId,
        fileName,
        fileSize: fileSize || 0,
        replyToMessageId
      });
    } finally {
      try { fs.rmSync(tmpDownloadPath, { force: true }); } catch (_) {}
      if (workDir) {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }

  // =========================================================
  // BUILD MENU, UPLOAD FLOW & WEB2APK (Screenshots 2, 10)
  // =========================================================
  async function sendBuildMenu(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const tgHtml =
      `<blockquote>⭐ <b>Build Flutter</b></blockquote>\n` +
      `Pilih tipe build:\n\n` +
      `🐞 <b>Debug</b> — Build cepat untuk testing\n` +
      `🚀 <b>Release</b> — Build untuk produksi\n` +
      `📦 <b>AAB</b> — Android App Bundle\n` +
      `⚡ <b>Split APK</b> — APK ringan (arm64, 1 file)\n` +
      `🌐 <b>Build Web</b> — Output Flutter Web (ZIP)\n` +
      `🌐 <b>Web to APK</b> — Ubah web menjadi APK\n\n` +
      `⚙️ <i>Opsi Aktif: ${rich.esc(summarizeBuildOptions(ctx.from.id))}</i>`;

    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('🐞 Debug APK', 'ff_mode_debug', 'success'), rgbCallback('🚀 Release APK', 'ff_mode_release', 'success')],
      [rgbCallback('📦 App Bundle', 'ff_mode_aab', 'primary'), rgbCallback('⚡ Split APK', 'ff_mode_split-apk', 'primary')],
      [rgbCallback('🌐 Build Web', 'ff_mode_web', 'success'), rgbCallback('🌐 Web to APK', 'ff_web2apk', 'success')],
      [rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary'), rgbCallback('🔍 Inspect', 'ff_inspect', 'primary')],
      [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
    ]);

    return renderCard(ctx, tgHtml, keyboard, { ...options, forceTelegramHtml: true, withBanner: true });
  }

  async function startModeUpload(ctx, mode, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);

    if (db.getSettings().maintenanceMode && !ownerFlag) {
      const busyHtml = '<h2>🚦 SERVER SEDANG MAINTENANCE</h2><blockquote>Server build sedang dalam mode pemeliharaan terjadwal agar proses aktif tetap stabil. Silakan coba kembali beberapa menit lagi.</blockquote>';
      return renderCard(ctx, busyHtml, backToMenuKeyboard(), { ...options, noPhoto: true });
    }

    const healthyWorkers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!healthyWorkers.length) {
      const html = ownerFlag
        ? '<h2>⚠️ WORKER BELUM DIATUR</h2><blockquote>Belum ada GitHub Worker aktif. Gunakan <code>/setgithub &lt;token&gt;</code> untuk setup server build.</blockquote>'
        : '<h2>⚠️ LAYANAN BUILD BELUM SIAP</h2><blockquote>Server build sedang belum aktif. Silakan hubungi owner bot.</blockquote>';
      return renderCard(ctx, html, Markup.inlineKeyboard([
        ...(ownerFlag ? [[rgbCallback('⚙️ MultiWorker GitHub', 'ff_gh_menu', 'primary')]] : []),
        [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
      ]), { ...options, noPhoto: true });
    }

    clearPending(ctx.chat.id, ctx.from.id);
    const maxFileMb = Number(config.build?.maxUploadMb || 20);
    const maxLabel = maxFileMb >= 1000 ? '2 GB' : `${maxFileMb} MB`;
    const modeLabel = mode === 'release'
      ? '💙 RELEASE'
      : mode === 'debug'
        ? '🐞 DEBUG'
        : (builder.MODE_LABELS[mode] || mode);

    const html = '<h2>🔨 Siap Build Flutter!</h2><hr/>' +
      rich.table(
        ['Parameter', 'Detail'],
        [
          ['📦 Mode', modeLabel],
          ['✅ Format', '.zip / .dart / URL'],
          ['✅ Wajib', 'pubspec.yaml'],
          ['✅ Maks', maxLabel]
        ]
      ) +
      '<p><i>Kirim file ZIP project Flutter kamu atau tempel link proyek sekarang!</i></p>';

    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary'), rgbCallback('🔄 Ganti Mode', 'ff_build_menu', 'primary')],
      [rgbCallback('❌ Batalkan', 'ff_build_cancel', 'danger')]
    ]);

    const res = await renderCard(ctx, html, keyboard, { ...options, noPhoto: true });
    setPending(ctx.chat.id, ctx.from.id, { kind: 'build', mode, promptMsgId: res?.message_id || null });
    return res;
  }

  async function sendWebToApkPrompt(ctx, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);
    if (db.getSettings().maintenanceMode && !ownerFlag) {
      return renderCard(ctx, '<h2>🚦 SERVER SEDANG MAINTENANCE</h2><blockquote>Server build sedang dalam mode pemeliharaan. Silakan coba kembali beberapa menit lagi.</blockquote>', backToMenuKeyboard(), { ...options, noPhoto: true });
    }
    const healthyWorkers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!healthyWorkers.length) {
      const msg = ownerFlag
        ? 'Belum ada GitHub Worker aktif. Gunakan <code>/setgithub &lt;token&gt;</code> dulu.'
        : 'Server build sedang belum aktif. Silakan hubungi owner bot.';
      return renderCard(ctx, `<h2>⚠️ SERVER BELUM SIAP</h2><blockquote>${msg}</blockquote>`, backToMenuKeyboard(), { ...options, noPhoto: true });
    }

    clearPending(ctx.chat.id, ctx.from.id);
    const html = '<h2>🌐 Web to APK</h2><hr/>' +
      '<blockquote>Kirim URL website yang ingin diubah menjadi APK Android (contoh: <code>https://example.com</code>).\n\n' +
      'Aplikasi akan dibundle dengan WebView penuh, progress bar, dan navigasi tombol Back Android.</blockquote>';
    const kb = Markup.inlineKeyboard([
      [rgbCallback('❌ Batalkan', 'ff_build_cancel', 'danger')]
    ]);
    const res = await renderCard(ctx, html, kb, { ...options, noPhoto: true });
    setPending(ctx.chat.id, ctx.from.id, { kind: 'web2apk', promptMsgId: res?.message_id || null });
    return res;
  }

  // =========================================================
  // LAPOR BUG / REPORT FLOW (Screenshot 4)
  // =========================================================
  async function sendReportPrompt(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const tgHtml =
      `📝 <b>MENU LAPORAN</b>\n\n` +
      `<blockquote>Ketik alasan dan detail laporan kamu dengan jelas, lalu kirim lewat chat.\n\n` +
      `⚠️ Laporan palsu tidak akan diproses.</blockquote>`;
    const kb = Markup.inlineKeyboard([
      [rgbCallback('❌ Batalkan Laporan', 'ff_report_cancel', 'danger')]
    ]);
    const res = await renderCard(ctx, tgHtml, kb, { ...options, forceTelegramHtml: true, withBanner: true });
    setPending(ctx.chat.id, ctx.from.id, { kind: 'report', promptMsgId: res?.message_id || null });
    return res;
  }

  // =========================================================
  // QUEUE & HISTORY
  // =========================================================
  async function sendQueueView(ctx, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);
    const myId = String(ctx.from.id);
    const snap = builder.getQueueSnapshot();
    const lines = [];

    if (snap.running.length) {
      lines.push('<b>⚡ SEDANG BERJALAN</b>');
      for (const j of snap.running) {
        const displayUser = ownerFlag || String(j.userId) === myId ? j.username : 'User';
        const workerTag = ownerFlag && j.workerLabel ? ` [${rich.esc(j.workerLabel)}]` : '';
        lines.push(`• <b>#${j.id}</b> · ${rich.esc(j.appName)} (${rich.esc(j.mode)})${workerTag}\n  ${rich.esc(makeProgressBar(j.percent, 10))} — ${rich.esc(j.stage)}\n  User: ${rich.esc(displayUser)}`);
      }
    } else {
      lines.push('<b>⚡ SEDANG BERJALAN</b>\n• Tidak ada build yang sedang berjalan.');
    }

    lines.push('');
    if (snap.waiting.length) {
      lines.push('<b>⏳ DAFTAR ANTRIAN</b>');
      for (const w of snap.waiting.slice(0, 15)) {
        const displayUser = ownerFlag || String(w.userId) === myId ? w.username : 'User';
        lines.push(`#${w.position}. <b>#${w.id}</b> · ${rich.esc(w.appName)} (${rich.esc(w.mode)}) — ${rich.esc(displayUser)}`);
      }
    } else {
      lines.push('<b>⏳ DAFTAR ANTRIAN</b>\n• Antrian kosong.');
    }

    const html = '<h2>📊 ANTRIAN BUILD</h2>' +
      rich.table(
        ['Statistik', 'Status'],
        [
          ['Slot Paralel', `${snap.running.length}/${snap.maxConcurrent} terpakai`],
          ['Menunggu', `${snap.waiting.length} proyek`]
        ]
      ) +
      `<br/><blockquote>${lines.join('\n')}</blockquote>`;

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🔄 Refresh', 'ff_queue', 'primary'), rgbCallback('🔨 Build APK', 'ff_build_menu', 'success')],
      [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
    ]);
    return renderCard(ctx, html, kb, { ...options, noPhoto: true });
  }

  // =========================================================
  // INFRASTRUCTURE, TOOLS, BUILD OPTIONS, INSPECTOR
  // =========================================================
  async function sendInfraView(ctx, options = {}) {
    const snap = builder.getQueueSnapshot();
    const healthyWorkers = snap.workers.filter((w) => w.healthy).length;
    const totalUsers = Object.keys(db.getAllUsers() || {}).length;
    const globalStats = db.getGlobalBuildStats();
    const maintOn = Boolean(db.getSettings().maintenanceMode);

    let pingMs = 0;
    try {
      const t0 = Date.now();
      await ctx.telegram.getMe();
      pingMs = Date.now() - t0;
    } catch (_) {
      pingMs = 0;
    }
    const pingBadge = pingMs <= 120 ? '🟢 Bagus' : pingMs <= 350 ? '🟡 Sedang' : '🔴 Lambat';

    const cpus = os.cpus() || [];
    const cpuModel = (cpus[0]?.model || 'Virtual CPU').replace(/\s+/g, ' ').trim();
    const cpuCores = cpus.length || 1;
    const load1 = Number((os.loadavg() || [0])[0] || 0);
    const loadPct = ((load1 / cpuCores) * 100).toFixed(1);
    const totalMem = os.totalmem();
    const usedMem = Math.max(0, totalMem - os.freemem());
    const ramPct = totalMem > 0 ? ((usedMem / totalMem) * 100).toFixed(1) : '0.0';
    const disk = getDiskUsageSafe();
    const uptimeStr = formatUptimeReadable(process.uptime());

    const tgHtml =
      `🤖 <b>Bot Info</b>\n` +
      `<blockquote>📦 <b>Nama</b>    : <b>${rich.esc(config.botName || 'FlutterForge Bot')}</b> v5.0\n` +
      `${maintOn ? '🟡 <b>Status</b>  : Maintenance Guard' : '🟢 <b>Status</b>  : Online / Aktif'}\n` +
      `⏱ <b>Uptime</b>  : ${rich.esc(uptimeStr)}\n` +
      `👥 <b>User DB</b> : ${totalUsers} pengguna\n` +
      `✅ <b>Sukses</b>  : ${globalStats.totalSuccess} build\n` +
      `❌ <b>Gagal</b>   : ${globalStats.totalFailed} build\n` +
      `📈 <b>Rate</b>    : ${globalStats.successRate}%</blockquote>\n\n` +
      `📊 <b>Queue Engine</b>\n` +
      `<blockquote>⏳ <b>Menunggu</b>  : ${snap.waiting.length}\n` +
      `☁️ <b>Staging</b>   : ${snap.stagingCount || 0}\n` +
      `⚙️ <b>Building</b>  : ${snap.buildingCount || 0} (kapasitas ${snap.maxConcurrent} slot · ${healthyWorkers}/${snap.workers.length} worker)</blockquote>\n\n` +
      `☁️ <b>Cloud Server</b>\n` +
      `<blockquote>🌐 <b>Engine</b>  : GitHub Actions MultiWorker\n` +
      `⚡ <b>Ping</b>    : ${pingMs > 0 ? `${pingMs}ms — ${pingBadge}` : '🟢 Lokal Aktif'}\n` +
      `🐧 <b>OS</b>      : ${rich.esc(os.platform())} ${rich.esc(os.release())} (${rich.esc(os.arch())})</blockquote>\n\n` +
      `💾 <b>Hardware</b>\n` +
      `<blockquote>🧠 <b>CPU</b>     : ${rich.esc(cpuModel)} (${cpuCores} Core)\n` +
      `⚡ <b>Load</b>    : ${loadPct}%\n` +
      `🗄 <b>RAM</b>     : ${formatBytes(usedMem)} / ${formatBytes(totalMem)} (${ramPct}%)\n` +
      `${disk ? `💿 <b>SSD</b>     : ${rich.esc(disk.text)}` : '💿 <b>SSD</b>     : Tersedia'}</blockquote>\n\n` +
      `🕒 <i>${rich.esc(formatWibTime())}</i>`;

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🔄 Refresh', 'ff_infra', 'primary'), rgbCallback('🏠 Menu Utama', 'menu', 'success')]
    ]);
    return renderCard(ctx, tgHtml, kb, { ...options, forceTelegramHtml: true, noPhoto: true });
  }

  async function sendToolsMenu(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const tgHtml =
      `<blockquote>🛠 <b>TOOLS MENU · ${rich.esc(config.botName || 'FlutterForge Bot')}</b></blockquote>\n` +
      `⬡ <b>Version</b> : 5.0.0\n` +
      `⬡ <b>Engine</b>  : MultiWorker Cloud Builder\n` +
      `⬡ <b>Opsi</b>    : ${rich.esc(summarizeBuildOptions(ctx.from.id))}\n` +
      `⬡ <b>Owner</b>   : ${rich.esc(config.ownerName || '@tzuyashop')}\n\n` +
      `<blockquote>⚡ Pilih button di bawah untuk edit APK, inspeksi, atau ambil source website.</blockquote>`;

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🎨 Warna APK', 'ff_tool_color', 'success'), rgbCallback('🌐 Domain APK', 'ff_tool_domain', 'primary')],
      [rgbCallback('🖼 Icon APK', 'ff_tool_icon', 'success'), rgbCallback('🏷 Nama APK', 'ff_tool_appname', 'primary')],
      [rgbCallback('📦 Package ID', 'ff_tool_rename', 'success'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary')],
      [rgbCallback('🔍 Inspect', 'ff_inspect', 'success'), rgbCallback('📖 Panduan', 'help', 'primary')],
      [rgbCallback('🌍 Get Website', 'ff_tool_getweb', 'success'), rgbCallback('✨ Cek Icon', 'ff_tool_checkicon', 'primary')],
      [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
    ]);
    return renderCard(ctx, tgHtml, kb, { ...options, forceTelegramHtml: true, withBanner: true });
  }

  async function sendBuildOptionsMenu(ctx, options = {}) {
    const opts = getBuildOptions(ctx.from.id);
    const html = '<h2>⚙️ OPSI BUILD FLUTTER</h2><hr/>' +
      '<blockquote>Atur channel Flutter dan mode kompilasi sebelum build. Secara default bot memakai <b>ARM64 Fast</b> agar build selesai lebih cepat &amp; ringan.</blockquote>' +
      rich.table(
        ['Opsi', 'Status Saat Ini'],
        [
          ['Flutter Channel', opts.channel.toUpperCase()],
          ['Mode ABI APK', opts.universalAbi ? '🔄 Universal (Semua ABI)' : '⚡ ARM64 Fast (~3-5 menit)'],
          ['No Tree-Shake Icons', opts.noTreeShakeIcons ? '✅ Aktif (anti-error icon font)' : '➖ Nonaktif'],
          ['Obfuscate Code', opts.obfuscate ? '✅ Aktif (--obfuscate)' : '➖ Nonaktif'],
          ['Product Flavor', opts.flavor ? opts.flavor : '➖ Default']
        ]
      );

    const kb = Markup.inlineKeyboard([
      [
        rgbCallback(`${opts.channel === 'stable' ? '● ' : ''}Stable`, 'ff_opt_ch_stable', opts.channel === 'stable' ? 'success' : 'primary'),
        rgbCallback(`${opts.channel === 'beta' ? '● ' : ''}Beta`, 'ff_opt_ch_beta', opts.channel === 'beta' ? 'success' : 'primary'),
        rgbCallback(`${opts.channel === 'master' ? '● ' : ''}Master`, 'ff_opt_ch_master', opts.channel === 'master' ? 'success' : 'primary')
      ],
      [
        rgbCallback(`TreeShake: ${opts.noTreeShakeIcons ? 'OFF' : 'ON'}`, 'ff_opt_treeshake', opts.noTreeShakeIcons ? 'success' : 'primary'),
        rgbCallback(`ABI: ${opts.universalAbi ? 'Universal' : 'ARM64'}`, 'ff_opt_universal', opts.universalAbi ? 'primary' : 'success')
      ],
      [
        rgbCallback(`Obfuscate: ${opts.obfuscate ? 'ON' : 'OFF'}`, 'ff_opt_obfuscate', opts.obfuscate ? 'success' : 'primary'),
        rgbCallback('🏷 Set Flavor', 'ff_opt_flavor', 'primary')
      ],
      [rgbCallback('♻️ Reset Default', 'ff_opt_reset', 'danger'), rgbCallback('🔨 Menu Build', 'ff_build_menu', 'success')],
      [rgbCallback('⬅️ Tools Menu', 'ff_tools', 'primary')]
    ]);
    return renderCard(ctx, html, kb, { ...options, noPhoto: true });
  }

  async function sendInspectPrompt(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const html = '<h2>🔍 Pre-Flight Inspector</h2><hr/>' +
      '<blockquote>Kirim file proyek <b>.zip</b> / <b>.dart</b> atau tempel link repo untuk menganalisis struktur Flutter, versi SDK, package, dan potensi error Gradle sebelum proses build dijalankan.</blockquote>';
    const kb = Markup.inlineKeyboard([
      [rgbCallback('❌ Batal', 'ff_tools', 'danger'), rgbCallback('🏠 Menu Utama', 'menu', 'primary')]
    ]);
    const res = await renderCard(ctx, html, kb, { ...options, noPhoto: true });
    setPending(ctx.chat.id, ctx.from.id, { kind: 'inspect', promptMsgId: res?.message_id || null });
    return res;
  }

  async function renderProjectInspectCard(ctx, info, sourceLabel, existingMsgId = null, quickPayload = null) {
    const warnText = info.warnings.length
      ? info.warnings.map((w) => `• ${rich.esc(w)}`).join('\n')
      : '• Tidak ditemukan masalah konfigurasi kritikal. Siap dibuild.';

    const html = '<h2>🔍 Hasil Inspeksi Proyek</h2><hr/>' +
      rich.table(
        ['Parameter', 'Detail'],
        [
          ['Sumber', sourceLabel],
          ['Nama Proyek', `${info.appName} (v${info.version})`],
          ['Status Siap', info.ready ? '✅ Siap Build' : '⚠️ Butuh Penyesuaian Otomatis'],
          ['Pubspec / Main', `${info.hasPubspec ? '✅ pubspec.yaml' : '⚙️ Auto-scaffold'} · ${info.hasLibMain ? '✅ lib/main.dart' : '⚙️ Auto-entry'}`],
          ['Target Platform', `${info.hasAndroidGradle ? '🤖 Android' : '🤖 Auto-Android'} · ${info.hasWeb ? '🌐 Web' : '🌐 Auto-Web'}`],
          ['SDK Constraint', info.sdkConstraint],
          ['File Dart', `${info.dartFileCount} file (${formatBytes(info.totalSizeBytes)})`],
          ['Dependencies', info.dependenciesCount > 0 ? `${info.dependenciesCount} pkg (${info.sampleDeps.slice(0, 5).join(', ')})` : 'Core Flutter'],
          ...(info.androidAppId ? [['Application ID', info.androidAppId]] : []),
          ...(info.androidMinSdk ? [['Min SDK', info.androidMinSdk]] : []),
          ...(info.androidFlavors.length ? [['Product Flavors', info.androidFlavors.join(', ')]] : [])
        ]
      ) +
      `<br/><blockquote><b>Catatan Pemeriksaan:</b>\n${warnText}</blockquote>`;

    if (quickPayload) {
      setPendingFile(ctx.chat.id, ctx.from.id, { ...quickPayload, promptMsgId: existingMsgId || null });
    }

    const kb = quickPayload
      ? Markup.inlineKeyboard([
          [rgbCallback('🚀 Build Release', 'ff_qbuild_release', 'success'), rgbCallback('🐞 Build Debug', 'ff_qbuild_debug', 'success')],
          [rgbCallback('📦 Build AAB', 'ff_qbuild_aab', 'primary'), rgbCallback('🌐 Web ZIP', 'ff_qbuild_web', 'primary')],
          [rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary'), rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
        ])
      : Markup.inlineKeyboard([
          [rgbCallback('🔍 Inspect Lagi', 'ff_inspect', 'success'), rgbCallback('⬅️ Tools Menu', 'ff_tools', 'primary')]
        ]);

    const sent = await rich.replace(ctx.chat.id, existingMsgId, {
      richHtml: html,
      keyboard: kb,
      replyTo: existingMsgId ? undefined : ctx.message?.message_id
    });
    if (sent?.message_id) {
      trackMenuMsg(ctx.chat.id, sent.message_id);
      if (quickPayload) {
        setPendingFile(ctx.chat.id, ctx.from.id, { ...quickPayload, promptMsgId: sent.message_id });
      }
    }
    return sent;
  }

  // =========================================================
  // OWNER PANELS: MULTI-WORKER GITHUB, NOTIFICATIONS, MEMBERS
  // =========================================================
  async function sendGithubMenu(ctx, options = {}) {
    if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), { ...options, noPhoto: true });
    const snap = builder.getQueueSnapshot();
    const workers = snap.workers || [];

    const tableRows = workers.length
      ? workers.map((w) => [
          `#${w.index}`,
          w.login ? `@${w.login}` : 'Auto-detect',
          w.repo,
          `${w.active}/${w.capacity} slot`,
          w.cooldownUntil > Date.now() ? '⏳ Cooldown' : (w.healthy ? '✅ Aktif' : '⚠️ Perlu Cek')
        ])
      : [['-', 'Belum ada worker', '-', '-', '❌ Kosong']];

    const html = '<h2>⚙️ MULTIWORKER GITHUB</h2><hr/>' +
      rich.table(['No', 'Akun', 'Repo', 'Slot', 'Status'], tableRows) +
      `<br/><blockquote>Total kapasitas paralel: <b>${snap.maxConcurrent}</b> build (${snap.maxPerWorker} slot/worker). Repo build dibuat saat proses berjalan dan dihapus otomatis setelah selesai.\n` +
      '<b>Command Khusus Owner:</b>\n' +
      '<code>/setgithub &lt;token&gt;</code> — set worker utama\n' +
      '<code>/addworker &lt;token&gt;</code> — tambah worker baru\n' +
      '<code>/delworker &lt;no|username&gt;</code> — hapus worker\n' +
      '<code>/setconcurrency &lt;1-20&gt;</code> — atur slot per worker\n' +
      '<code>/setuprepo [nama_repo]</code> — sync repo worker</blockquote>';

    const rows = [
      [rgbCallback('🔑 Set Worker Utama', 'ff_gh_prompt', 'primary'), rgbCallback('➕ Tambah Worker', 'ff_gh_add', 'success')],
      [rgbCallback('🔄 Sync Semua Worker', 'ff_gh_sync', 'primary'), rgbCallback('⬅️ Owner Menu', 'owner_menu', 'danger')]
    ];
    if (workers.length > 0) {
      const delBtns = workers.slice(0, 4).map((w) => rgbCallback(`🗑️ Hapus #${w.index}`, `ff_gh_del_${w.index}`, 'danger'));
      rows.splice(1, 0, delBtns);
    }

    return renderCard(ctx, html, Markup.inlineKeyboard(rows), { ...options, noPhoto: true });
  }

  async function sendNotifMenu(ctx, options = {}) {
    if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), { ...options, noPhoto: true });
    const settings = db.getSettings();
    const ch = db.getNotifyChannelId() || 'Belum diset';
    const n = settings.notif || {};

    const html = '<h2>🔔 NOTIFIKASI CHANNEL</h2><hr/>' +
      rich.table(
        ['Jenis Notifikasi', 'Status'],
        [
          ['Channel Target', ch],
          ['Antrian Build', n.queued ? '✅ ON' : '❌ OFF'],
          ['Persentase Build (%)', n.progress ? '✅ ON' : '❌ OFF'],
          ['Build Sukses', n.success ? '✅ ON' : '❌ OFF']
        ]
      ) +
      '<br/><blockquote>Channel hanya menerima info antrian, persentase build, dan build sukses. Error build selalu dikirim langsung ke user pembuat build.\nSet channel dengan <code>/setchannel -100xxxxxxxxxx</code>.</blockquote>';

    const kb = Markup.inlineKeyboard([
      [rgbCallback(`Antri: ${n.queued ? 'ON' : 'OFF'}`, 'ff_nt_queued', n.queued ? 'success' : 'danger'), rgbCallback(`Progress %: ${n.progress ? 'ON' : 'OFF'}`, 'ff_nt_progress', n.progress ? 'success' : 'danger')],
      [rgbCallback(`Sukses: ${n.success ? 'ON' : 'OFF'}`, 'ff_nt_success', n.success ? 'success' : 'danger'), rgbCallback('📢 Set Channel ID', 'ff_ch_prompt', 'primary')],
      [rgbCallback('⬅️ Owner Menu', 'owner_menu', 'primary')]
    ]);
    return renderCard(ctx, html, kb, { ...options, noPhoto: true });
  }

  async function sendUserListMenu(ctx, page = 1, options = {}) {
    if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), { ...options, noPhoto: true });
    const allUsers = Object.keys(db.getAllUsers() || {});
    if (!allUsers.length) {
      return renderCard(ctx, '<h2>👥 LIST MEMBER</h2><blockquote>Belum ada member yang tercatat.</blockquote>', Markup.inlineKeyboard([[rgbCallback('⬅️ Owner Menu', 'owner_menu', 'primary')]]), { ...options, noPhoto: true });
    }

    const perPage = 10;
    const totalPages = Math.max(1, Math.ceil(allUsers.length / perPage));
    const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
    const slice = allUsers.slice((current - 1) * perPage, current * perPage);
    const tableRows = slice.map((id) => {
      const acct = db.getUserAccount(id, isOwner(id));
      return [
        id,
        acct.username || '-',
        `${acct.roleDef.badge} ${acct.roleDef.name}`,
        `${acct.totalBuilds || 0} (${acct.successBuilds || 0} OK)`
      ];
    });

    const nav = [];
    if (current > 1) nav.push(rgbCallback('⬅️ Prev', `ff_user_list_${current - 1}`, 'primary'));
    if (current < totalPages) nav.push(rgbCallback('Next ➡️', `ff_user_list_${current + 1}`, 'primary'));

    const kb = Markup.inlineKeyboard([
      ...(nav.length ? [nav] : []),
      [rgbCallback('⬅️ Owner Menu', 'owner_menu', 'danger')]
    ]);

    const html = `<h2>👥 LIST MEMBER (${allUsers.length}) · Hal ${current}/${totalPages}</h2><hr/>` +
      rich.table(['User ID', 'Username', 'Role', 'Total Build'], tableRows);

    return renderCard(ctx, html, kb, { ...options, noPhoto: true });
  }

  async function applyChannelSetting(ctx, rawCh, promptMsgId = null) {
    if (!isOwner(ctx?.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Menu ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const chId = String(rawCh || '').trim();
    if (!chId) return sendNotifMenu(ctx);
    let chatTitle = '';
    try {
      const chatInfo = await ctx.telegram.getChat(chId);
      chatTitle = chatInfo?.title ? ` (${chatInfo.title})` : '';
    } catch (err) {
      const errHtml = `<h2>⚠️ CHANNEL TIDAK DAPAT DIAKSES</h2><blockquote>Pastikan ID/username channel <code>${rich.esc(chId)}</code> benar dan bot sudah menjadi admin di channel tersebut.\nDetail: ${rich.esc(err.message)}</blockquote>`;
      const kb = Markup.inlineKeyboard([[rgbCallback('🔔 Kelola Notif', 'ff_notif_menu', 'primary')]]);
      const sent = await rich.replace(ctx.chat.id, promptMsgId, { richHtml: errHtml, keyboard: kb });
      if (sent?.message_id) trackMenuMsg(ctx.chat.id, sent.message_id);
      return sent;
    }
    db.updateSettings({ notifyChannelId: chId });
    const okHtml = `<h2>✅ CHANNEL TERSIMPAN</h2><blockquote>Channel notifikasi diatur ke <code>${rich.esc(chId)}</code>${rich.esc(chatTitle)}.</blockquote>`;
    const kb = Markup.inlineKeyboard([[rgbCallback('🔔 Kelola Notif', 'ff_notif_menu', 'success')]]);
    const sent = await rich.replace(ctx.chat.id, promptMsgId, { richHtml: okHtml, keyboard: kb });
    if (sent?.message_id) trackMenuMsg(ctx.chat.id, sent.message_id);
    return sent;
  }

  // =========================================================
  // CALLBACK ACTIONS (Core + Web2APK + Report + All Tools)
  // =========================================================
  bot.action('ff_build_menu', async (ctx) => { await safeAnswer(ctx); return sendBuildMenu(ctx, { edit: true }); });
  bot.action('ff_web2apk', async (ctx) => { await safeAnswer(ctx); return sendWebToApkPrompt(ctx, { edit: true }); });
  bot.action('ff_report', async (ctx) => { await safeAnswer(ctx); return sendReportPrompt(ctx, { edit: true }); });
  bot.action('ff_report_cancel', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx, 'Laporan dibatalkan');
    return renderCard(ctx, '<h2>❌ LAPORAN DIBATALKAN</h2><blockquote>Sesi laporan telah dibatalkan.</blockquote>', backToMenuKeyboard(), { edit: true, noPhoto: true });
  });
  bot.action('ff_infra', async (ctx) => { await safeAnswer(ctx, 'Status diperbarui'); return sendInfraView(ctx, { edit: true }); });
  bot.action('ff_tools', async (ctx) => { await safeAnswer(ctx); return sendToolsMenu(ctx, { edit: true }); });
  bot.action('ff_inspect', async (ctx) => { await safeAnswer(ctx); return sendInspectPrompt(ctx, { edit: true }); });
  bot.action('ff_opts_menu', async (ctx) => { await safeAnswer(ctx); return sendBuildOptionsMenu(ctx, { edit: true }); });

  // Tools actions (Screenshot 11)
  bot.action('ff_tool_color', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🎨 Ganti Warna Theme APK</h2><hr/><blockquote>Kirim kode warna <b>Hex 6 digit</b> yang diinginkan (contoh: <code>#2563EB</code> atau <code>#10B981</code>).</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_color_hex', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_tool_domain', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🌐 Ganti Domain APK</h2><hr/><blockquote>Kirim pasangan domain lama &amp; domain baru dengan format:\n<code>domain-lama.com -> domain-baru.com</code></blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_domain_pair', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_tool_icon', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🖼 Ganti Icon APK</h2><hr/><blockquote>Kirim gambar <b>Foto</b> atau file <b>PNG/JPG</b> icon baru kamu terlebih dahulu (rekomendasi rasio 1:1).</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_icon_img', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_tool_appname', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🏷 Ganti Nama APK</h2><hr/><blockquote>Ketik <b>nama aplikasi baru</b> yang ingin dipasang di proyek Flutter kamu (maks 48 karakter).</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_appname_text', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_tool_rename', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>📦 Rename Package ID</h2><hr/><blockquote>Ketik <b>Package ID baru</b> (format: <code>com.perusahaan.namaapp</code>).</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_rename_pkg', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_tool_getweb', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🌍 Get Website Source</h2><hr/><blockquote>Kirim URL website publik (<code>https://...</code>) untuk mengunduh source HTML &amp; metadata asetnya dalam bentuk arsip <b>.zip</b>.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_getweb_url', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_tool_checkicon', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>✨ Cek Emoji &amp; Icon Proyek</h2><hr/><blockquote>Kirim file proyek <b>.zip</b> atau <b>.dart</b> untuk menghitung asset icon, custom font, penggunaan <code>Icons.*</code>, dan emoji Unicode.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_checkicon_zip', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action(/^ff_opt_ch_(stable|beta|master)$/, async (ctx) => {
    setBuildOptions(ctx.from.id, { channel: ctx.match[1] });
    await safeAnswer(ctx, `Channel -> ${ctx.match[1].toUpperCase()}`);
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_opt_treeshake', async (ctx) => {
    const next = !getBuildOptions(ctx.from.id).noTreeShakeIcons;
    setBuildOptions(ctx.from.id, { noTreeShakeIcons: next });
    await safeAnswer(ctx, `no-tree-shake-icons: ${next ? 'ON' : 'OFF'}`);
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_opt_universal', async (ctx) => {
    const next = !getBuildOptions(ctx.from.id).universalAbi;
    setBuildOptions(ctx.from.id, { universalAbi: next });
    await safeAnswer(ctx, `ABI: ${next ? 'Universal (All ABI)' : 'ARM64 Fast'}`);
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_opt_obfuscate', async (ctx) => {
    const next = !getBuildOptions(ctx.from.id).obfuscate;
    setBuildOptions(ctx.from.id, { obfuscate: next });
    await safeAnswer(ctx, `Obfuscate: ${next ? 'ON' : 'OFF'}`);
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_opt_flavor', async (ctx) => {
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🏷 SET PRODUCT FLAVOR</h2><blockquote>Kirim nama flavor Android (contoh: <code>prod</code>, <code>staging</code>) atau ketik <code>clear</code> untuk menghapus.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_opts_menu', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'setflavor', promptMsgId: res?.message_id || null });
    return res;
  });
  bot.action('ff_opt_reset', async (ctx) => {
    userBuildOptions.delete(String(ctx.from.id));
    await safeAnswer(ctx, 'Opsi direset ke default');
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_maint_toggle', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    const nextMaint = !Boolean(db.getSettings().maintenanceMode);
    db.updateSettings({ maintenanceMode: nextMaint });
    await safeAnswer(ctx, `Maintenance ${nextMaint ? 'AKTIF' : 'NONAKTIF'}`);
    return sendInfraView(ctx, { edit: true });
  });

  bot.action(/^ff_mode_(debug|release|aab|split-apk|web)$/, async (ctx) => {
    await safeAnswer(ctx, `Mode ${ctx.match[1].toUpperCase()}`);
    return startModeUpload(ctx, ctx.match[1], { edit: true });
  });
  bot.action(/^ff_qbuild_(debug|release|aab|split-apk|web)$/, async (ctx) => {
    const mode = ctx.match[1];
    const fileMeta = getPendingFile(ctx.chat.id, ctx.from.id);
    if (!fileMeta) {
      await safeAnswer(ctx, 'Sesi proyek kedaluwarsa');
      return startModeUpload(ctx, mode, { edit: true });
    }
    clearPending(ctx.chat.id, ctx.from.id);
    const existingMsgId = ctx.callbackQuery?.message?.message_id || fileMeta.promptMsgId || null;
    await safeAnswer(ctx, `Memulai ${mode.toUpperCase()}...`);
    try {
      if (fileMeta.kind === 'remote' && fileMeta.remoteSource) {
        const prepMsg = await rich.replace(ctx.chat.id, existingMsgId, {
          tg: `⏳ <b>Menyiapkan build ${rich.esc(fileMeta.remoteSource.appName || 'proyek link')}...</b>`,
          forceTelegramHtml: true
        });
        await builder.enqueueBuild({
          userId: ctx.from.id,
          username: getDisplayUsername(ctx),
          chatId: ctx.chat.id,
          replyToMessageId: fileMeta.replyToMessageId,
          existingMsgId: prepMsg?.message_id || existingMsgId,
          mode,
          buildOptions: getBuildOptions(ctx.from.id),
          remoteSource: fileMeta.remoteSource
        });
      } else {
        await downloadTelegramAndQueue(ctx, {
          fileId: fileMeta.fileId,
          fileName: fileMeta.fileName,
          replyToMessageId: fileMeta.replyToMessageId,
          existingMsgId,
          mode
        });
      }
    } catch (err) {
      await renderBuildTriggerError(ctx, err, existingMsgId, mode);
    }
  });
  bot.action('ff_build_cancel', async (ctx) => {
    clearPending(ctx.chat.id, ctx.from.id);
    await safeAnswer(ctx, 'Dibatalkan');
    return renderCard(ctx, '<h2>❌ DIBATALKAN</h2><blockquote>Sesi upload build dibatalkan.</blockquote>', backToMenuKeyboard(), { edit: true, noPhoto: true });
  });
  bot.action(/^ff_cbuild_([A-Za-z0-9]+)$/, async (ctx) => {
    const res = await builder.cancelBuild(ctx.match[1], ctx.from.id, isOwner(ctx.from.id));
    if (!res.ok) return safeAnswer(ctx, res.reason || 'Tidak dapat membatalkan');
    return safeAnswer(ctx, 'Build dibatalkan');
  });
  bot.action('ff_queue', async (ctx) => { await safeAnswer(ctx, 'Antrian diperbarui'); return sendQueueView(ctx, { edit: true }); });
  bot.action(/^ff_user_list_(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    return sendUserListMenu(ctx, Number(ctx.match[1]), { edit: true });
  });
  bot.action('ff_gh_menu', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    return sendGithubMenu(ctx, { edit: true });
  });

  bot.action(/^ff_gh_del_(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    const removed = db.removeGithubWorker(ctx.match[1]);
    await safeAnswer(ctx, removed ? 'Worker dihapus' : 'Worker tidak ditemukan');
    return sendGithubMenu(ctx, { edit: true });
  });

  bot.action('ff_gh_prompt', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>🔑 SET GITHUB WORKER UTAMA</h2><blockquote>Kirim Personal Access Token GitHub kamu sekarang (scope <b>repo</b>, <b>workflow</b>, <b>delete_repo</b>). Pesan token langsung dihapus demi keamanan.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_gh_menu', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'setgithub', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_gh_add', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>➕ TAMBAH WORKER GITHUB</h2><blockquote>Kirim token GitHub akun baru (scope <b>repo</b>, <b>workflow</b>, <b>delete_repo</b>) untuk menambah kapasitas paralel MultiWorker.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_gh_menu', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'addworker', promptMsgId: res?.message_id || null });
    return res;
  });

  bot.action('ff_gh_sync', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    const workers = db.getGithubWorkers();
    if (!workers.length) {
      await safeAnswer(ctx, 'Belum ada worker');
      return sendGithubMenu(ctx, { edit: true });
    }
    await safeAnswer(ctx, 'Menyinkronkan semua worker...');
    const results = [];
    for (const w of workers) {
      try {
        const info = await github.ensureBuildRepo({ forceSyncWorkflow: true, token: w.token, repoName: w.repo });
        db.updateWorkerMeta(w.id, { login: info.owner, healthy: true });
        results.push([`#${w.index} @${info.owner}`, info.repo, '✅ Siap']);
      } catch (err) {
        db.updateWorkerMeta(w.id, { healthy: false });
        results.push([`#${w.index} ${w.login || '-'}`, w.repo, `❌ ${err.message.slice(0, 40)}`]);
      }
    }
    builder.pumpQueue();
    const html = '<h2>🔄 HASIL SYNC MULTIWORKER</h2>' + rich.table(['Worker', 'Repo', 'Status'], results);
    return renderCard(ctx, html, Markup.inlineKeyboard([[rgbCallback('⬅️ MultiWorker', 'ff_gh_menu', 'primary')]]), { edit: true, noPhoto: true });
  });

  bot.action('ff_notif_menu', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    return sendNotifMenu(ctx, { edit: true });
  });
  bot.action('ff_ch_prompt', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    const res = await renderCard(
      ctx,
      '<h2>📢 SET NOTIFICATION CHANNEL</h2><blockquote>Kirim ID channel target sekarang (contoh: <code>-1001234567890</code>). Pastikan bot sudah menjadi admin di channel tersebut.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_notif_menu', 'danger')]]),
      { edit: true, noPhoto: true }
    );
    setPending(ctx.chat.id, ctx.from.id, { kind: 'setchannel', promptMsgId: res?.message_id || null });
    return res;
  });
  bot.action(/^ff_nt_(queued|progress|success)$/, async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    const key = ctx.match[1];
    const current = db.getSettings().notif;
    db.updateSettings({ notif: { [key]: !current[key] } });
    await safeAnswer(ctx, `${key} -> ${!current[key] ? 'ON' : 'OFF'}`);
    return sendNotifMenu(ctx, { edit: true });
  });

  // =========================================================
  // COMMANDS
  // =========================================================
  bot.command('build', (ctx) => sendBuildMenu(ctx));
  bot.command('queue', (ctx) => sendQueueView(ctx));
  bot.command('infra', (ctx) => sendInfraView(ctx));
  bot.command('status', (ctx) => sendInfraView(ctx));
  bot.command('tools', (ctx) => sendToolsMenu(ctx));
  bot.command('inspect', (ctx) => sendInspectPrompt(ctx));
  bot.command('lapor', (ctx) => sendReportPrompt(ctx));
  bot.command('report', (ctx) => sendReportPrompt(ctx));

  bot.command('web2apk', async (ctx) => {
    const tokens = String(ctx.message?.text || '').trim().split(/\s+/).slice(1);
    const urlArg = tokens[0] || '';
    const titleArg = tokens.slice(1).join(' ').trim();
    if (!urlArg) return sendWebToApkPrompt(ctx);
    try {
      const parsed = normalizer.assertSafePublicHttpUrl(urlArg);
      return await builder.enqueueBuild({
        userId: ctx.from.id,
        username: getDisplayUsername(ctx),
        chatId: ctx.chat.id,
        replyToMessageId: ctx.message?.message_id,
        mode: 'release',
        buildOptions: getBuildOptions(ctx.from.id),
        webToApkUrl: parsed.toString(),
        webToApkTitle: titleArg
      });
    } catch (err) {
      return renderBuildTriggerError(ctx, err, null, null);
    }
  });

  bot.command('maintenance', (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const arg = String(ctx.message?.text || '').trim().split(/\s+/)[1]?.toLowerCase();
    const cur = Boolean(db.getSettings().maintenanceMode);
    const next = arg === 'on' || arg === 'true' ? true : (arg === 'off' || arg === 'false' ? false : !cur);
    db.updateSettings({ maintenanceMode: next });
    return renderCard(
      ctx,
      `<h2>🚦 MAINTENANCE MODE: ${next ? 'AKTIF' : 'NONAKTIF'}</h2><blockquote>${next ? 'Build baru dari user sementara ditahan tanpa mengganggu proses yang sedang berjalan.' : 'Server kembali menerima permintaan build dari seluruh pengguna.'}</blockquote>`,
      ownerMenuKeyboard(),
      { noPhoto: true }
    );
  });
  bot.command('listusers', (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    return sendUserListMenu(ctx, 1);
  });
  bot.command('workers', (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    return sendGithubMenu(ctx);
  });

  bot.command('cancelbuild', async (ctx) => {
    const id = String(ctx.message.text || '').trim().split(/\s+/)[1];
    if (!id) return renderCard(ctx, '<h2>ℹ️ FORMAT</h2><blockquote>Gunakan <code>/cancelbuild &lt;BUILD_ID&gt;</code>.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const res = await builder.cancelBuild(id, ctx.from.id, isOwner(ctx.from.id));
    if (!res.ok) return renderCard(ctx, `<h2>⚠️ GAGAL MEMBATALKAN</h2><blockquote>${rich.esc(res.reason)}</blockquote>`, backToMenuKeyboard(), { noPhoto: true });
    return renderCard(ctx, `<h2>⛔ BUILD DIBATALKAN</h2><blockquote>Build <code>#${rich.esc(res.job.id)}</code> telah dibatalkan (${res.phase}).</blockquote>`, backToMenuKeyboard(), { noPhoto: true });
  });

  bot.command('setgithub', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const token = String(ctx.message.text || '').trim().split(/\s+/).slice(1).join(' ').trim();
    try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
    if (!token) return sendGithubMenu(ctx);
    return applyWorkerToken(ctx, token, true);
  });

  bot.command('addworker', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const token = String(ctx.message.text || '').trim().split(/\s+/).slice(1).join(' ').trim();
    try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
    if (!token) return renderCard(ctx, 'Format: <code>/addworker &lt;GITHUB_TOKEN&gt;</code>', Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu', 'primary')]]), { noPhoto: true });
    return applyWorkerToken(ctx, token, false);
  });

  bot.command('delworker', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const key = String(ctx.message.text || '').trim().split(/\s+/)[1];
    if (!key) return renderCard(ctx, 'Format: <code>/delworker &lt;nomor|username&gt;</code>', Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu', 'primary')]]), { noPhoto: true });
    const removed = db.removeGithubWorker(key);
    if (!removed) return renderCard(ctx, '❌ Worker tidak ditemukan.', Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu', 'primary')]]), { noPhoto: true });
    return renderCard(ctx, `✅ Worker <b>${rich.esc(removed.login || removed.id)}</b> berhasil dihapus.`, Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu', 'primary')]]), { noPhoto: true });
  });

  bot.command('setconcurrency', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const n = Number(String(ctx.message.text || '').trim().split(/\s+/)[1]);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      return renderCard(ctx, 'Format: <code>/setconcurrency &lt;1-20&gt;</code> (jumlah build paralel per worker)', backToMenuKeyboard(), { noPhoto: true });
    }
    db.updateSettings({ maxPerWorker: n });
    builder.pumpQueue();
    const snap = builder.getQueueSnapshot();
    return renderCard(ctx, `✅ Kapasitas per worker diatur ke <b>${n}</b> slot. Total kapasitas saat ini: <b>${snap.maxConcurrent}</b> build paralel.`, Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu', 'primary')]]), { noPhoto: true });
  });

  bot.command('setuprepo', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const repoArg = String(ctx.message.text || '').trim().split(/\s+/)[1];
    if (repoArg) db.updateSettings({ githubRepo: repoArg.trim() });
    const workers = db.getGithubWorkers();
    if (!workers.length) return renderCard(ctx, '❌ Belum ada worker. Jalankan <code>/setgithub &lt;token&gt;</code> dulu.', backToMenuKeyboard(), { noPhoto: true });

    const rows = [];
    for (const w of workers) {
      try {
        const targetRepo = repoArg ? repoArg.trim() : w.repo;
        const info = await github.ensureBuildRepo({ forceSyncWorkflow: true, token: w.token, repoName: targetRepo });
        db.updateWorkerMeta(w.id, { login: info.owner, repo: info.repo, healthy: true });
        rows.push([`#${w.index} @${info.owner}`, info.repo, '✅ Ready']);
      } catch (err) {
        rows.push([`#${w.index}`, w.repo, `❌ ${err.message.slice(0, 40)}`]);
      }
    }
    builder.pumpQueue();
    return renderCard(ctx, '<h2>✅ SYNC REPO WORKER</h2><hr/>' + rich.table(['Worker', 'Repo', 'Status'], rows), Markup.inlineKeyboard([[rgbCallback('🔨 Test Build', 'ff_build_menu', 'success')]]), { noPhoto: true });
  });

  async function presentRemoteModeChoice(ctx, remoteSource) {
    if (db.getSettings().maintenanceMode && !isOwner(ctx.from.id)) {
      return renderCard(ctx, '<h2>🚦 SERVER SEDANG MAINTENANCE</h2><blockquote>Server build sedang dalam mode jeda pemeliharaan agar proses aktif tetap stabil. Silakan coba beberapa menit lagi.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    }
    const healthyWorkers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!healthyWorkers.length) {
      const msg = isOwner(ctx.from.id)
        ? 'Belum ada GitHub Worker aktif. Jalankan <code>/setgithub &lt;token&gt;</code> dulu sebelum build.'
        : 'Server build sedang belum aktif. Silakan hubungi owner bot.';
      return renderCard(ctx, `<h2>⚠️ SERVER BUILD BELUM SIAP</h2><blockquote>${msg}</blockquote>`, backToMenuKeyboard(), { noPhoto: true });
    }

    const html = '<h2>🔗 LINK PROYEK DITERIMA</h2><hr/>' +
      rich.table(
        ['Sumber Proyek', 'Nilai'],
        [
          ['Nama Proyek', remoteSource.appName],
          ['Tipe Sumber', remoteSource.kind.toUpperCase()],
          ['Opsi Build', summarizeBuildOptions(ctx.from.id)]
        ]
      ) +
      '<br/><blockquote>Pilih target output di bawah untuk memulai proses build.</blockquote>';

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🐞 Debug APK', 'ff_qbuild_debug', 'success'), rgbCallback('🚀 Release APK', 'ff_qbuild_release', 'success')],
      [rgbCallback('📦 App Bundle (AAB)', 'ff_qbuild_aab', 'primary'), rgbCallback('⚡ Split APK', 'ff_qbuild_split-apk', 'primary')],
      [rgbCallback('🌐 Flutter Web (ZIP)', 'ff_qbuild_web', 'success'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary')],
      [rgbCallback('❌ Batal', 'ff_build_cancel', 'danger')]
    ]);

    const sent = await renderCard(ctx, html, kb, { noPhoto: true });
    setPendingFile(ctx.chat.id, ctx.from.id, {
      kind: 'remote',
      remoteSource,
      replyToMessageId: ctx.message?.message_id,
      promptMsgId: sent?.message_id || null
    });
    return sent;
  }

  bot.command('buildurl', async (ctx) => {
    const urlArg = String(ctx.message?.text || '').trim().split(/\s+/).slice(1).join(' ').trim();
    if (!urlArg) {
      return renderCard(
        ctx,
        '<h2>🔗 BUILD DARI LINK</h2><blockquote>Gunakan <code>/buildurl &lt;url&gt;</code> dengan link GitHub Repo, Google Drive, Dropbox, atau direct <code>.zip</code> URL.</blockquote>',
        backToMenuKeyboard(),
        { noPhoto: true }
      );
    }
    try {
      const parsed = normalizer.parseRemoteSource(urlArg);
      if (!parsed) {
        return renderCard(ctx, '<h2>⚠️ LINK TIDAK VALID</h2><blockquote>Masukkan URL <code>https://...</code> yang valid.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
      }
      return await presentRemoteModeChoice(ctx, parsed);
    } catch (err) {
      return renderCard(ctx, `<h2>⚠️ LINK DITOLAK</h2><blockquote>${rich.esc(err.message)}</blockquote>`, backToMenuKeyboard(), { noPhoto: true });
    }
  });

  bot.command('setchannel', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const chId = String(ctx.message.text || '').trim().split(/\s+/)[1];
    return applyChannelSetting(ctx, chId);
  });

  async function applyWorkerToken(ctx, token, replacePrimary = true, promptMsgId = null) {
    if (!isOwner(ctx?.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Fitur ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
    const waitSent = await rich.replace(ctx.chat.id, promptMsgId, {
      tg: '⏳ <b>Memverifikasi token GitHub &amp; menyiapkan repository worker...</b>',
      forceTelegramHtml: true
    });
    const statusMsgId = waitSent?.message_id || promptMsgId;

    try {
      const user = await github.verifyToken(token);
      const worker = db.addGithubWorker({ token, login: user.login, replacePrimary });
      const info = await github.ensureBuildRepo({ forceSyncWorkflow: true, token: worker.token, repoName: worker.repo });
      db.updateWorkerMeta(worker.id, { login: info.owner, repo: info.repo, healthy: true });
      builder.pumpQueue();

      const snap = builder.getQueueSnapshot();
      const html = `<h2>✅ ${replacePrimary ? 'WORKER UTAMA' : 'WORKER BARU'} SIAP</h2><hr/>` +
        rich.table(
          ['Komponen', 'Status'],
          [
            ['Akun Worker', `@${info.owner}`],
            ['Repository', `${info.owner}/${info.repo} (${info.created ? 'Baru Dibuat' : 'Aktif'})`],
            ['Total Worker', `${snap.workers.length} worker (${snap.maxConcurrent} slot paralel)`]
          ]
        );

      const finalSent = await rich.replace(ctx.chat.id, statusMsgId, {
        richHtml: html,
        keyboard: Markup.inlineKeyboard([
          [rgbCallback('⚙️ MultiWorker', 'ff_gh_menu', 'primary'), rgbCallback('🔨 Mulai Build', 'ff_build_menu', 'success')]
        ])
      });
      if (finalSent?.message_id) trackMenuMsg(ctx.chat.id, finalSent.message_id);
      return finalSent;
    } catch (err) {
      const failSent = await rich.replace(ctx.chat.id, statusMsgId, {
        richHtml: `<h2>❌ TOKEN WORKER TIDAK VALID</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('🔑 Coba Lagi', replacePrimary ? 'ff_gh_prompt' : 'ff_gh_add', 'danger')]])
      });
      if (failSent?.message_id) trackMenuMsg(ctx.chat.id, failSent.message_id);
      return failSent;
    }
  }

  // =========================================================
  // HELPER: PATCH ZIP FROM TELEGRAM DOCUMENT IN TOOLS FLOW
  // =========================================================
  async function handleZipPatchTool(ctx, st, doc) {
    const fileName = String(doc.file_name || 'project.zip');
    const ext = path.extname(fileName).toLowerCase();
    const existingMsgId = st.promptMsgId || null;

    if (ext !== '.zip') {
      const sent = await rich.replace(ctx.chat.id, existingMsgId, {
        richHtml: '<h2>⚠️ FORMAT FILE SALAH</h2><blockquote>Tool editor hanya menerima arsip proyek <b>.zip</b>.</blockquote>',
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
      });
      if (sent?.message_id) {
        st.promptMsgId = sent.message_id;
        setPending(ctx.chat.id, ctx.from.id, st);
        trackMenuMsg(ctx.chat.id, sent.message_id);
      }
      return;
    }

    const sizeErr = checkUploadSizeLimit(doc);
    if (sizeErr) {
      await rich.replace(ctx.chat.id, existingMsgId, {
        richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${rich.esc(sizeErr)}</blockquote>`,
        keyboard: backToMenuKeyboard()
      });
      clearPending(ctx.chat.id, ctx.from.id);
      return;
    }

    clearPending(ctx.chat.id, ctx.from.id);
    const workMsg = await rich.replace(ctx.chat.id, existingMsgId, {
      tg: `⏳ <b>Memproses ${rich.esc(fileName)}...</b>`,
      forceTelegramHtml: true,
      replyTo: existingMsgId ? undefined : ctx.message.message_id
    });
    const statusMsgId = workMsg?.message_id || existingMsgId;

    let tmpIn = null;
    let tmpIcon = null;
    let tmpOut = null;
    try {
      tmpIn = await downloadTelegramToTmp(ctx, doc.file_id, '.zip');
      const baseOut = path.basename(fileName, '.zip').replace(/[^a-zA-Z0-9_-]/g, '_') || 'project';
      tmpOut = path.join(os.tmpdir(), `ff-out-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.zip`);

      let summaryRows = [];
      let outFileName = `${baseOut}-edited.zip`;

      if (st.kind === 'tool_color_zip') {
        const res = normalizer.patchZipThemeColor(tmpIn, tmpOut, st.hexColor);
        outFileName = `${baseOut}-color.zip`;
        summaryRows = [['🎨 Warna Baru', res.hexColor], ['📝 File Diubah', `${res.changes} file`]];
      } else if (st.kind === 'tool_domain_zip') {
        const res = normalizer.patchZipDomain(tmpIn, tmpOut, st.oldDomain, st.newDomain);
        outFileName = `${baseOut}-domain.zip`;
        summaryRows = [['🌐 Domain Lama', res.oldDomain], ['✅ Domain Baru', res.newDomain], ['📝 File Diubah', `${res.changes} file`]];
      } else if (st.kind === 'tool_appname_zip') {
        const res = normalizer.patchZipAppName(tmpIn, tmpOut, st.appName);
        outFileName = `${baseOut}-renamed-app.zip`;
        summaryRows = [['🏷 Nama Baru', res.newName], ['📝 File Diubah', `${res.changes} file`]];
      } else if (st.kind === 'tool_rename_zip') {
        const res = normalizer.patchZipPackageId(tmpIn, tmpOut, st.packageId);
        outFileName = `${baseOut}-${res.dartPkgName}.zip`;
        summaryRows = [['📦 Package ID', res.packageId], ['📛 Dart Name', res.dartPkgName], ['📝 File Diubah', `${res.changes} file`]];
      } else if (st.kind === 'tool_icon_zip') {
        tmpIcon = await downloadTelegramToTmp(ctx, st.iconFileId, '.png');
        const iconBuf = fs.readFileSync(tmpIcon);
        const res = normalizer.patchZipIcon(tmpIn, tmpOut, iconBuf);
        outFileName = `${baseOut}-new-icon.zip`;
        summaryRows = [['🖼 Target Icon', `${res.written} resolusi (mipmap + web)`]];
      }

      const cap = `✅ <b>PROYEK BERHASIL DIEDIT</b>\n\n` +
        `<blockquote>${summaryRows.map(([k, v]) => `<b>${rich.esc(k)}:</b> ${rich.esc(v)}`).join('\n')}</blockquote>\n` +
        `📦 Kirim file ini kembali untuk langsung di-build APK/AAB!`;

      await ctx.telegram.sendDocument(
        ctx.chat.id,
        { source: tmpOut, filename: outFileName },
        {
          caption: cap,
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [rgbCallback('🔨 Build Sekarang', 'ff_build_menu', 'success'), rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary')],
            [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
          ])
        }
      );
      if (statusMsgId) await rich.del(ctx.chat.id, statusMsgId);
    } catch (err) {
      const errSent = await rich.replace(ctx.chat.id, statusMsgId, {
        richHtml: `<h2>❌ GAGAL MENGEDIT PROYEK</h2><blockquote>${rich.esc(err?.message || err)}</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary'), rgbCallback('🏠 Menu Utama', 'menu', 'danger')]])
      });
      if (errSent?.message_id) trackMenuMsg(ctx.chat.id, errSent.message_id);
    } finally {
      for (const p of [tmpIn, tmpIcon, tmpOut]) {
        if (p) try { fs.rmSync(p, { force: true }); } catch (_) {}
      }
    }
  }

  // =========================================================
  // UPLOAD / PHOTO / TEXT INPUT CAPTURE MIDDLEWARE
  // =========================================================
  bot.on('photo', async (ctx, next) => {
    const photos = ctx.message?.photo;
    if (!Array.isArray(photos) || !photos.length) return next();
    const st = getPending(ctx.chat?.id, ctx.from?.id);
    if (!st || st.kind !== 'tool_icon_img') return next();

    const best = photos[photos.length - 1];
    const promptMsgId = st.promptMsgId || null;
    const res = await rich.replace(ctx.chat.id, promptMsgId, {
      richHtml: '<h2>🖼 Icon Diterima</h2><hr/><blockquote>Sekarang kirim arsip proyek Flutter (<b>.zip</b>) yang ingin diganti icon-nya!</blockquote>',
      keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
    });
    if (res?.message_id) trackMenuMsg(ctx.chat.id, res.message_id);
    setPending(ctx.chat.id, ctx.from.id, {
      kind: 'tool_icon_zip',
      iconFileId: best.file_id,
      promptMsgId: res?.message_id || promptMsgId
    });
  });

  bot.on('document', async (ctx, next) => {
    const doc = ctx.message?.document;
    if (!doc) return next();
    const st = getPending(ctx.chat?.id, ctx.from?.id);
    const fileName = String(doc.file_name || 'project.zip');
    const ext = path.extname(fileName).toLowerCase();
    const isPrivate = ctx.chat?.type === 'private';

    if (st && st.kind === 'tool_icon_img') {
      if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
        const sent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: '<h2>⚠️ FORMAT GAMBAR SALAH</h2><blockquote>Kirim foto atau file gambar <b>.png</b> / <b>.jpg</b> / <b>.webp</b>.</blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (sent?.message_id) {
          st.promptMsgId = sent.message_id;
          setPending(ctx.chat.id, ctx.from.id, st);
          trackMenuMsg(ctx.chat.id, sent.message_id);
        }
        return;
      }
      if (doc.file_size && doc.file_size > 5 * 1024 * 1024) {
        const sent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: '<h2>⚠️ ICON TERLALU BESAR</h2><blockquote>Ukuran file gambar icon maksimal 5 MB.</blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (sent?.message_id) trackMenuMsg(ctx.chat.id, sent.message_id);
        return;
      }
      const res = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
        richHtml: '<h2>🖼 Icon Diterima</h2><hr/><blockquote>Sekarang kirim arsip proyek Flutter (<b>.zip</b>) yang ingin diganti icon-nya!</blockquote>',
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
      });
      if (res?.message_id) trackMenuMsg(ctx.chat.id, res.message_id);
      setPending(ctx.chat.id, ctx.from.id, {
        kind: 'tool_icon_zip',
        iconFileId: doc.file_id,
        promptMsgId: res?.message_id || st.promptMsgId || null
      });
      return;
    }

    if (st && ['tool_color_zip', 'tool_domain_zip', 'tool_appname_zip', 'tool_rename_zip', 'tool_icon_zip'].includes(st.kind)) {
      return handleZipPatchTool(ctx, st, doc);
    }

    if (st && st.kind === 'tool_checkicon_zip') {
      if (ext !== '.zip' && ext !== '.dart') {
        const sent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: '<h2>⚠️ FORMAT SALAH</h2><blockquote>Kirim file proyek <b>.zip</b> atau <b>.dart</b>.</blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (sent?.message_id) {
          st.promptMsgId = sent.message_id;
          setPending(ctx.chat.id, ctx.from.id, st);
          trackMenuMsg(ctx.chat.id, sent.message_id);
        }
        return;
      }
      const sizeErr = checkUploadSizeLimit(doc);
      if (sizeErr) {
        await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${rich.esc(sizeErr)}</blockquote>`,
          keyboard: backToMenuKeyboard()
        });
        clearPending(ctx.chat.id, ctx.from.id);
        return;
      }
      const existingMsgId = st.promptMsgId || null;
      clearPending(ctx.chat.id, ctx.from.id);
      const waitMsg = await rich.replace(ctx.chat.id, existingMsgId, {
        tg: `⏳ <b>Memeriksa emoji &amp; icon pada ${rich.esc(fileName)}...</b>`,
        forceTelegramHtml: true,
        replyTo: existingMsgId ? undefined : ctx.message.message_id
      });
      const statusId = waitMsg?.message_id || existingMsgId;
      let tmpFile = null;
      try {
        tmpFile = await downloadTelegramToTmp(ctx, doc.file_id, ext);
        const rep = normalizer.inspectEmojiAndIcons(tmpFile, fileName);
        const html = '<h2>✨ HASIL CEK EMOJI &amp; ICON</h2><hr/>' +
          rich.table(
            ['Komponen', 'Hasil Deteksi'],
            [
              ['📦 Proyek', rep.appName],
              ['🖼 File Asset Icon', `${rep.iconCount} file`],
              ['🔤 Custom Fonts', `${rep.fontCount} file`],
              ['🧩 Material Icons.*', `${rep.materialIconsUsed} pemakaian`],
              ['😀 Emoji Unicode', `${rep.emojiCount} emoji di Dart`],
              ['📐 Material / Cupertino', `${rep.usesMaterial ? '✅ Material' : '➖'} · ${rep.usesCupertino ? '✅ Cupertino' : '➖'}`]
            ]
          ) +
          (rep.sampleIcons.length ? `<br/><blockquote><b>Contoh Asset Icon:</b>\n${rep.sampleIcons.map((s) => `• <code>${rich.esc(s)}</code>`).join('\n')}</blockquote>` : '');
        const done = await rich.replace(ctx.chat.id, statusId, {
          richHtml: html,
          keyboard: Markup.inlineKeyboard([
            [rgbCallback('✨ Cek Lagi', 'ff_tool_checkicon', 'success'), rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary')],
            [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
          ])
        });
        if (done?.message_id) trackMenuMsg(ctx.chat.id, done.message_id);
      } catch (err) {
        const fail = await rich.replace(ctx.chat.id, statusId, {
          richHtml: `<h2>❌ GAGAL MEMERIKSA FILE</h2><blockquote>${rich.esc(err?.message || err)}</blockquote>`,
          keyboard: Markup.inlineKeyboard([[rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary')]])
        });
        if (fail?.message_id) trackMenuMsg(ctx.chat.id, fail.message_id);
      } finally {
        if (tmpFile) try { fs.rmSync(tmpFile, { force: true }); } catch (_) {}
      }
      return;
    }

    const sizeErr = checkUploadSizeLimit(doc);
    if (st && st.kind === 'inspect') {
      if (ext !== '.zip' && ext !== '.dart') {
        await rich.send(ctx.chat.id, {
          richHtml: '<h2>⚠️ FORMAT FILE SALAH</h2><blockquote>Inspeksi hanya mendukung file <b>.zip</b> atau <b>.dart</b>.</blockquote>',
          replyTo: ctx.message.message_id
        });
        return;
      }
      if (sizeErr) {
        await rich.send(ctx.chat.id, {
          richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${rich.esc(sizeErr)}</blockquote>`,
          replyTo: ctx.message.message_id
        });
        return;
      }
      const existingMsgId = st.promptMsgId || null;
      clearPending(ctx.chat.id, ctx.from.id);
      const waitMsg = await rich.replace(ctx.chat.id, existingMsgId, {
        tg: `⏳ <b>Menganalisis struktur ${rich.esc(fileName)}...</b>`,
        forceTelegramHtml: true,
        replyTo: existingMsgId ? undefined : ctx.message.message_id
      });
      const statusId = waitMsg?.message_id || existingMsgId;
      try {
        await downloadTelegramAndInspect(ctx, {
          fileId: doc.file_id,
          fileName,
          fileSize: doc.file_size || 0,
          replyToMessageId: ctx.message.message_id,
          existingMsgId: statusId
        });
      } catch (err) {
        const failSent = await rich.replace(ctx.chat.id, statusId, {
          richHtml: `<h2>❌ GAGAL MENGINSPEKSI FILE</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
          keyboard: backToMenuKeyboard()
        });
        if (failSent?.message_id) trackMenuMsg(ctx.chat.id, failSent.message_id);
      }
      return;
    }

    if (!st || st.kind !== 'build') {
      if (!isPrivate || (ext !== '.zip' && ext !== '.dart')) return next();

      if (sizeErr) {
        await rich.send(ctx.chat.id, {
          richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${rich.esc(sizeErr)}</blockquote>`,
          replyTo: ctx.message.message_id
        });
        return;
      }

      if (db.getSettings().maintenanceMode && !isOwner(ctx.from.id)) {
        await rich.send(ctx.chat.id, {
          richHtml: '<h2>🚦 SERVER SEDANG MAINTENANCE</h2><blockquote>Server build sedang dalam mode jeda pemeliharaan agar proses aktif tetap stabil. Silakan coba beberapa menit lagi.</blockquote>',
          replyTo: ctx.message.message_id
        });
        return;
      }

      const healthyWorkers = db.getGithubWorkers().filter((w) => w.healthy);
      if (!healthyWorkers.length) {
        const msg = isOwner(ctx.from.id)
          ? 'Belum ada GitHub Worker aktif. Jalankan <code>/setgithub &lt;token&gt;</code> dulu sebelum build.'
          : 'Server build sedang belum aktif. Silakan hubungi owner bot.';
        await rich.send(ctx.chat.id, {
          richHtml: `<h2>⚠️ SERVER BUILD BELUM SIAP</h2><blockquote>${msg}</blockquote>`,
          replyTo: ctx.message.message_id
        });
        return;
      }

      const html = '<h2>📦 FILE PROYEK DITERIMA</h2><hr/>' +
        rich.table(
          ['Detail File', 'Nilai'],
          [
            ['Nama File', fileName],
            ['Ukuran', doc.file_size ? formatBytes(doc.file_size) : '-'],
            ['Opsi Build', summarizeBuildOptions(ctx.from.id)]
          ]
        ) +
        '<br/><blockquote>Pilih target output di bawah untuk memulai proses build.</blockquote>';

      const sent = await renderCard(
        ctx,
        html,
        Markup.inlineKeyboard([
          [rgbCallback('🐞 Debug APK', 'ff_qbuild_debug', 'success'), rgbCallback('🚀 Release APK', 'ff_qbuild_release', 'success')],
          [rgbCallback('📦 App Bundle (AAB)', 'ff_qbuild_aab', 'primary'), rgbCallback('⚡ Split APK', 'ff_qbuild_split-apk', 'primary')],
          [rgbCallback('🌐 Flutter Web (ZIP)', 'ff_qbuild_web', 'success'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary')],
          [rgbCallback('❌ Batalkan', 'ff_build_cancel', 'danger')]
        ]),
        { noPhoto: true }
      );

      setPendingFile(ctx.chat.id, ctx.from.id, {
        kind: 'file',
        fileId: doc.file_id,
        fileName,
        fileSize: doc.file_size || 0,
        replyToMessageId: ctx.message.message_id,
        promptMsgId: sent?.message_id || null
      });
      return;
    }

    if (ext !== '.zip' && ext !== '.dart') {
      await rich.send(ctx.chat.id, {
        richHtml: '<h2>⚠️ FORMAT FILE SALAH</h2><blockquote>Format file harus <b>.zip</b> atau <b>.dart</b>, atau kirim link proyek.</blockquote>',
        replyTo: ctx.message.message_id
      });
      return;
    }

    if (sizeErr) {
      await rich.send(ctx.chat.id, {
        richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${rich.esc(sizeErr)}</blockquote>`,
        replyTo: ctx.message.message_id
      });
      return;
    }

    const existingMsgId = st.promptMsgId || null;
    clearPending(ctx.chat.id, ctx.from.id);

    try {
      await downloadTelegramAndQueue(ctx, {
        fileId: doc.file_id,
        fileName,
        replyToMessageId: ctx.message.message_id,
        existingMsgId,
        mode: st.mode
      });
    } catch (err) {
      await renderBuildTriggerError(ctx, err, existingMsgId, st.mode);
    }
  });

  bot.on('text', async (ctx, next) => {
    const raw = String(ctx.message?.text || '').trim();
    if (!raw || raw.startsWith('/')) return next();

    const st = getPending(ctx.chat?.id, ctx.from?.id);
    if (!st) {
      if (ctx.chat?.type === 'private' && /^https?:\/\/\S+$/i.test(raw)) {
        try {
          const parsed = normalizer.parseRemoteSource(raw);
          if (parsed) return await presentRemoteModeChoice(ctx, parsed);
        } catch (err) {
          await rich.send(ctx.chat.id, {
            richHtml: `<h2>⚠️ LINK DITOLAK</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
            replyTo: ctx.message.message_id
          });
          return;
        }
      }
      return next();
    }

    // Lapor Bug text capture
    if (st.kind === 'report') {
      const promptMsgId = st.promptMsgId || null;
      clearPending(ctx.chat.id, ctx.from.id);
      const reportText = raw.slice(0, 1500);
      const owners = getOwnerIds();
      const reportCard =
        `📝 <b>LAPORAN PENGGUNA BARU</b>\n\n` +
        `<blockquote>👤 <b>Pengirim:</b> ${rich.esc(getDisplayUsername(ctx))} (<code>${ctx.from.id}</code>)\n` +
        `🕒 <b>Waktu:</b> ${rich.esc(formatWibTime())}\n\n` +
        `<b>Isi Laporan:</b>\n${rich.esc(reportText)}</blockquote>`;
      let forwarded = 0;
      for (const oid of owners) {
        try {
          await rich.send(oid, { tg: reportCard, forceTelegramHtml: true });
          forwarded += 1;
        } catch (_) {}
      }
      const ack = await rich.replace(ctx.chat.id, promptMsgId, {
        richHtml: forwarded > 0
          ? '<h2>✅ LAPORAN TERKIRIM</h2><blockquote>Terima kasih! Laporan kamu sudah diteruskan ke owner bot untuk ditindaklanjuti.</blockquote>'
          : '<h2>⚠️ LAPORAN DICATAT</h2><blockquote>Terima kasih atas laporannya.</blockquote>',
        keyboard: backToMenuKeyboard()
      });
      if (ack?.message_id) trackMenuMsg(ctx.chat.id, ack.message_id);
      return;
    }

    // Web2APK URL capture
    if (st.kind === 'web2apk') {
      const promptMsgId = st.promptMsgId || null;
      try {
        const parsed = normalizer.assertSafePublicHttpUrl(raw);
        clearPending(ctx.chat.id, ctx.from.id);
        if (ctx.chat?.type === 'private') {
          try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
        }
        return await builder.enqueueBuild({
          userId: ctx.from.id,
          username: getDisplayUsername(ctx),
          chatId: ctx.chat.id,
          replyToMessageId: ctx.message.message_id,
          existingMsgId: promptMsgId,
          mode: 'release',
          buildOptions: getBuildOptions(ctx.from.id),
          webToApkUrl: parsed.toString()
        });
      } catch (err) {
        const errSent = await rich.replace(ctx.chat.id, promptMsgId, {
          richHtml: `<h2>⚠️ URL WEB TIDAK VALID</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batalkan', 'ff_build_cancel', 'danger')]])
        });
        if (errSent?.message_id) {
          setPending(ctx.chat.id, ctx.from.id, { kind: 'web2apk', promptMsgId: errSent.message_id });
          trackMenuMsg(ctx.chat.id, errSent.message_id);
        }
        return;
      }
    }

    // Tool text inputs (Color, Domain, AppName, RenamePkg, GetWebsite)
    if (st.kind === 'tool_color_hex') {
      const hexMatch = raw.match(/^#?([0-9a-fA-F]{6})$/);
      if (!hexMatch) {
        const errSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: '<h2>⚠️ HEX WARNA TIDAK VALID</h2><blockquote>Gunakan kode Hex 6 digit, misalnya <code>#2563EB</code>.</blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (errSent?.message_id) {
          setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_color_hex', promptMsgId: errSent.message_id });
          trackMenuMsg(ctx.chat.id, errSent.message_id);
        }
        return;
      }
      const hex = `#${hexMatch[1].toUpperCase()}`;
      const nextSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
        richHtml: `<h2>🎨 Warna Diset: ${rich.esc(hex)}</h2><hr/><blockquote>Sekarang kirim file arsip proyek Flutter (<b>.zip</b>) untuk menerapkan warna baru ini.</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
      });
      if (nextSent?.message_id) trackMenuMsg(ctx.chat.id, nextSent.message_id);
      setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_color_zip', hexColor: hex, promptMsgId: nextSent?.message_id || st.promptMsgId });
      return;
    }

    if (st.kind === 'tool_domain_pair') {
      const arrowParts = raw.split(/\s*(?:->|=>|,|\n)\s*/).map((s) => s.trim()).filter(Boolean);
      const spaceParts = arrowParts.length >= 2 ? arrowParts : raw.split(/\s+/).filter(Boolean);
      if (spaceParts.length < 2 || spaceParts[0].length < 3 || spaceParts[1].length < 3) {
        const errSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: '<h2>⚠️ FORMAT DOMAIN SALAH</h2><blockquote>Kirim format: <code>lama.com -> baru.com</code></blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (errSent?.message_id) {
          setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_domain_pair', promptMsgId: errSent.message_id });
          trackMenuMsg(ctx.chat.id, errSent.message_id);
        }
        return;
      }
      const nextSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
        richHtml: `<h2>🌐 Siap Ganti Domain</h2><hr/><blockquote><code>${rich.esc(spaceParts[0])}</code> → <code>${rich.esc(spaceParts[1])}</code>\n\nSekarang kirim arsip proyek Flutter (<b>.zip</b>).</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
      });
      if (nextSent?.message_id) trackMenuMsg(ctx.chat.id, nextSent.message_id);
      setPending(ctx.chat.id, ctx.from.id, {
        kind: 'tool_domain_zip',
        oldDomain: spaceParts[0],
        newDomain: spaceParts[1],
        promptMsgId: nextSent?.message_id || st.promptMsgId
      });
      return;
    }

    if (st.kind === 'tool_appname_text') {
      const cleanName = raw.replace(/[\r\n<>"]/g, '').trim().slice(0, 48);
      if (!cleanName) return;
      const nextSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
        richHtml: `<h2>🏷 Nama Baru: ${rich.esc(cleanName)}</h2><hr/><blockquote>Sekarang kirim arsip proyek Flutter (<b>.zip</b>) yang ingin diganti namanya.</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
      });
      if (nextSent?.message_id) trackMenuMsg(ctx.chat.id, nextSent.message_id);
      setPending(ctx.chat.id, ctx.from.id, {
        kind: 'tool_appname_zip',
        appName: cleanName,
        promptMsgId: nextSent?.message_id || st.promptMsgId
      });
      return;
    }

    if (st.kind === 'tool_rename_pkg') {
      const pkg = raw.toLowerCase().trim();
      if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(pkg)) {
        const errSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
          richHtml: '<h2>⚠️ FORMAT PACKAGE ID SALAH</h2><blockquote>Contoh yang benar: <code>com.perusahaan.namaapp</code></blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (errSent?.message_id) {
          setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_rename_pkg', promptMsgId: errSent.message_id });
          trackMenuMsg(ctx.chat.id, errSent.message_id);
        }
        return;
      }
      const nextSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
        richHtml: `<h2>📦 Package ID: <code>${rich.esc(pkg)}</code></h2><hr/><blockquote>Sekarang kirim arsip proyek Flutter (<b>.zip</b>).</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
      });
      if (nextSent?.message_id) trackMenuMsg(ctx.chat.id, nextSent.message_id);
      setPending(ctx.chat.id, ctx.from.id, {
        kind: 'tool_rename_zip',
        packageId: pkg,
        promptMsgId: nextSent?.message_id || st.promptMsgId
      });
      return;
    }

    if (st.kind === 'tool_getweb_url') {
      const promptMsgId = st.promptMsgId || null;
      let parsedUrl;
      try {
        parsedUrl = normalizer.assertSafePublicHttpUrl(raw);
      } catch (err) {
        const errSent = await rich.replace(ctx.chat.id, promptMsgId, {
          richHtml: `<h2>⚠️ URL DITOLAK</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_tools', 'danger')]])
        });
        if (errSent?.message_id) {
          setPending(ctx.chat.id, ctx.from.id, { kind: 'tool_getweb_url', promptMsgId: errSent.message_id });
          trackMenuMsg(ctx.chat.id, errSent.message_id);
        }
        return;
      }

      clearPending(ctx.chat.id, ctx.from.id);
      const waitMsg = await rich.replace(ctx.chat.id, promptMsgId, {
        tg: `⏳ <b>Mengambil source website ${rich.esc(parsedUrl.hostname)}...</b>`,
        forceTelegramHtml: true
      });
      const activeId = waitMsg?.message_id || promptMsgId;
      let arch = null;
      try {
        arch = await normalizer.fetchWebsiteSourceArchive(parsedUrl.toString());
        const cap = `🌍 <b>WEBSITE SOURCE BERHASIL DIAMBIL</b>\n\n` +
          `<blockquote><b>🔗 URL:</b> ${rich.esc(arch.url)}\n` +
          `<b>📄 Title:</b> ${rich.esc(arch.pageTitle)}\n` +
          `<b>🧩 Aset Terindeks:</b> ${arch.assetCount} link\n` +
          `<b>💾 Ukuran:</b> ${formatBytes(arch.sizeBytes)}</blockquote>`;
        await ctx.telegram.sendDocument(
          ctx.chat.id,
          { source: arch.zipPath, filename: arch.zipName },
          {
            caption: cap,
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [rgbCallback('🌍 Ambil Lagi', 'ff_tool_getweb', 'success'), rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary')],
              [rgbCallback('🏠 Menu Utama', 'menu', 'danger')]
            ])
          }
        );
        if (activeId) await rich.del(ctx.chat.id, activeId);
      } catch (err) {
        const fail = await rich.replace(ctx.chat.id, activeId, {
          richHtml: `<h2>❌ GAGAL MENGAMBIL WEBSITE</h2><blockquote>${rich.esc(err?.message || err)}</blockquote>`,
          keyboard: Markup.inlineKeyboard([[rgbCallback('🛠 Tools Menu', 'ff_tools', 'primary')]])
        });
        if (fail?.message_id) trackMenuMsg(ctx.chat.id, fail.message_id);
      } finally {
        if (arch?.workDir) try { fs.rmSync(arch.workDir, { recursive: true, force: true }); } catch (_) {}
      }
      return;
    }

    if (st.kind === 'setflavor') {
      const promptMsgId = st.promptMsgId || null;
      clearPending(ctx.chat.id, ctx.from.id);
      if (ctx.chat?.type === 'private') {
        try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
      }
      const lower = raw.toLowerCase();
      if (['clear', 'none', 'hapus', 'reset', '-'].includes(lower)) {
        setBuildOptions(ctx.from.id, { flavor: '' });
      } else if (/^[a-zA-Z0-9_-]{1,32}$/.test(raw)) {
        setBuildOptions(ctx.from.id, { flavor: raw });
      } else {
        return renderCard(ctx, '<h2>⚠️ NAMA FLAVOR TIDAK VALID</h2><blockquote>Gunakan huruf, angka, <code>-</code>, atau <code>_</code> (maks 32 karakter).</blockquote>', Markup.inlineKeyboard([[rgbCallback('⚙️ Opsi Build', 'ff_opts_menu', 'primary')]]), { noPhoto: true });
      }
      if (promptMsgId) {
        const fakeCtx = { ...ctx, callbackQuery: { message: { message_id: promptMsgId } } };
        return sendBuildOptionsMenu(fakeCtx, { edit: true });
      }
      return sendBuildOptionsMenu(ctx);
    }

    if (st.kind === 'inspect') {
      if (/^https?:\/\/\S+$/i.test(raw)) {
        try {
          const parsed = normalizer.parseRemoteSource(raw);
          if (parsed) {
            clearPending(ctx.chat.id, ctx.from.id);
            return await presentRemoteModeChoice(ctx, parsed);
          }
        } catch (err) {
          await rich.send(ctx.chat.id, {
            richHtml: `<h2>⚠️ LINK TIDAK VALID</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
            replyTo: ctx.message.message_id
          });
          return;
        }
      }
      await rich.send(ctx.chat.id, {
        richHtml: '<h2>🔍 KIRIM FILE ATAU LINK</h2><blockquote>Kirim file <b>.zip</b> / <b>.dart</b> atau tempel URL repository untuk diinspeksi.</blockquote>',
        replyTo: ctx.message.message_id
      });
      return;
    }

    if (st.kind === 'setgithub' || st.kind === 'addworker' || st.kind === 'setchannel') {
      clearPending(ctx.chat.id, ctx.from.id);
      if (!isOwner(ctx.from?.id)) {
        return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Fitur ini khusus owner.</blockquote>', backToMenuKeyboard(), { noPhoto: true });
      }
      const promptMsgId = st.promptMsgId || null;
      try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
      if (st.kind === 'setchannel') {
        return applyChannelSetting(ctx, raw, promptMsgId);
      }
      return applyWorkerToken(ctx, raw, st.kind === 'setgithub', promptMsgId);
    }

    if (st.kind === 'build') {
      if (/^https?:\/\/\S+$/i.test(raw)) {
        const existingMsgId = st.promptMsgId || null;
        try {
          const parsed = normalizer.parseRemoteSource(raw);
          if (parsed) {
            clearPending(ctx.chat.id, ctx.from.id);
            if (ctx.chat?.type === 'private') {
              try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
            }
            return await builder.enqueueBuild({
              userId: ctx.from.id,
              username: getDisplayUsername(ctx),
              chatId: ctx.chat.id,
              replyToMessageId: ctx.message.message_id,
              existingMsgId,
              mode: st.mode,
              buildOptions: getBuildOptions(ctx.from.id),
              remoteSource: parsed
            });
          }
        } catch (err) {
          await renderBuildTriggerError(ctx, err, existingMsgId, st.mode);
          return;
        }
      }

      const warnSent = await rich.replace(ctx.chat.id, st.promptMsgId || null, {
        richHtml: '<h2>📤 KIRIM FILE ATAU LINK PROYEK</h2><blockquote>Kirim dokumen <b>.zip</b> / <b>.dart</b>, atau tempel URL proyek.</blockquote>',
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batalkan', 'ff_build_cancel', 'danger'), rgbCallback('🔄 Ganti Mode', 'ff_build_menu', 'primary')]])
      });
      if (warnSent?.message_id) {
        st.promptMsgId = warnSent.message_id;
        setPending(ctx.chat.id, ctx.from.id, st);
        trackMenuMsg(ctx.chat.id, warnSent.message_id);
      }
      if (ctx.chat?.type === 'private') {
        try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
      }
      return;
    }

    return next();
  });

  return {
    builder,
    clearPending
  };
}

module.exports = {
  register
};
