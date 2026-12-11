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
  getDisplayUsername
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
      arm64Only: Boolean(cur.arm64Only),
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
    if (opts.arm64Only) flags.push('arm64');
    if (opts.obfuscate) flags.push('obfuscate');
    if (opts.flavor) flags.push(`flavor:${opts.flavor}`);
    return flags.length ? flags.join(', ') : `Standard (${opts.channel})`;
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

  async function renderBuildTriggerError(ctx, err, existingMsgId = null, retryMode = null) {
    const rawMsg = String(err?.message || err || 'Gagal memproses proyek');
    const isBusy = rawMsg.startsWith('SERVER_BUSY:');
    const cleanMsg = isBusy ? rawMsg.slice('SERVER_BUSY:'.length) : rawMsg;
    const errHtml = isBusy
      ? `<h2>🚦 SERVER SEDANG PADAT</h2><blockquote>${rich.esc(cleanMsg)}\n\nBuild yang sedang aktif tidak terganggu. Silakan coba kembali beberapa menit lagi.</blockquote>`
      : `<h2>❌ GAGAL MEMPROSES PROYEK</h2><blockquote>${rich.esc(cleanMsg)}</blockquote>`;
    const kb = retryMode && !isBusy
      ? Markup.inlineKeyboard([[rgbCallback('🔄 Coba Lagi', `ff_mode_${retryMode}`), rgbCallback('⬅️ Menu Utama', 'menu')]])
      : backToMenuKeyboard();

    if (existingMsgId && await rich.edit(ctx.chat.id, existingMsgId, { richHtml: errHtml, keyboard: kb })) {
      return null;
    }
    return rich.send(ctx.chat.id, {
      richHtml: errHtml,
      keyboard: kb,
      replyTo: ctx.message?.message_id
    });
  }

  async function downloadTelegramAndQueue(ctx, { fileId, fileName, replyToMessageId, existingMsgId = null, mode }) {
    const link = await ctx.telegram.getFileLink(fileId);
    const res = await fetch(link.toString());
    if (!res.ok) throw new Error(`Gagal mengunduh file dari Telegram (${res.status})`);

    const ext = path.extname(String(fileName || '.zip')).toLowerCase() || '.zip';
    const tmpDownloadPath = path.join(os.tmpdir(), `ff-tg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`);

    try {
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpDownloadPath));
      return await builder.enqueueBuild({
        userId: ctx.from.id,
        username: getDisplayUsername(ctx),
        chatId: ctx.chat.id,
        replyToMessageId,
        existingMsgId,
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
    const link = await ctx.telegram.getFileLink(fileId);
    const res = await fetch(link.toString());
    if (!res.ok) throw new Error(`Gagal mengunduh file dari Telegram (${res.status})`);

    const ext = path.extname(String(fileName || '.zip')).toLowerCase() || '.zip';
    const tmpDownloadPath = path.join(os.tmpdir(), `ff-insp-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`);
    let workDir = null;
    try {
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpDownloadPath));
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
  // BUILD MENU & UPLOAD FLOW
  // =========================================================
  async function sendBuildMenu(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const ownerFlag = isOwner(ctx.from.id);
    const acct = db.getUserAccount(ctx.from.id, ownerFlag);
    const snap = builder.getQueueSnapshot();
    const healthyCount = snap.workers.filter((w) => w.healthy).length;
    const statusAntrian = snap.maxConcurrent > 0
      ? `${snap.running.length}/${snap.maxConcurrent} slot · ${snap.waiting.length} antri`
      : 'Menunggu setup server build';

    const maxFileMb = Number(config.build?.maxUploadMb || 20);
    const maxUrlMb = Number(config.build?.maxUrlUploadMb || 2000);

    const rows = [
      ['Role', `${acct.roleDef.badge} ${acct.roleDef.name}`],
      ['Batas Upload', `${maxFileMb >= 1000 ? '2 GB' : `${maxFileMb} MB`} (File) · ${maxUrlMb >= 1000 ? '2 GB' : `${maxUrlMb} MB`} (Link)`],
      ['Opsi Aktif', summarizeBuildOptions(ctx.from.id)],
      ['Antrian', healthyCount > 0 ? statusAntrian : 'Belum siap']
    ];

    const html = '<h2>🔨 BUILD FLUTTER</h2>' +
      '<blockquote>Pilih target output build, lalu kirim file (.zip / .dart) atau tautan proyek (GitHub, GitLab, Bitbucket, Drive, ZIP URL).</blockquote>' +
      rich.table(['Parameter', 'Status'], rows);

    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('🐞 Debug APK', 'ff_mode_debug'), rgbCallback('🚀 Release APK', 'ff_mode_release')],
      [rgbCallback('📦 App Bundle (AAB)', 'ff_mode_aab'), rgbCallback('⚡ Split APK', 'ff_mode_split-apk')],
      [rgbCallback('🌐 Flutter Web (ZIP)', 'ff_mode_web'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu')],
      [rgbCallback('🔍 Inspect Proyek', 'ff_inspect'), rgbCallback('📜 History Build', 'ff_history')],
      [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
    ]);

    return renderCard(ctx, html, keyboard, options);
  }

  async function startModeUpload(ctx, mode, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);
    const acct = db.getUserAccount(ctx.from.id, ownerFlag);

    if (db.getSettings().maintenanceMode && !ownerFlag) {
      const busyHtml = '<h2>🚦 SERVER SEDANG MAINTENANCE</h2><blockquote>Server build sedang dalam mode pemeliharaan terjadwal agar proses aktif tetap stabil. Silakan coba kembali beberapa menit lagi.</blockquote>';
      return renderCard(ctx, busyHtml, backToMenuKeyboard(), options);
    }

    const healthyWorkers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!healthyWorkers.length) {
      const html = ownerFlag
        ? '<h2>⚠️ WORKER BELUM DIATUR</h2><blockquote>Belum ada GitHub Worker aktif. Gunakan <code>/setgithub &lt;token&gt;</code> untuk setup server build.</blockquote>'
        : '<h2>⚠️ LAYANAN BUILD BELUM SIAP</h2><blockquote>Server build sedang belum aktif. Silakan hubungi owner bot.</blockquote>';
      return renderCard(ctx, html, Markup.inlineKeyboard([
        ...(ownerFlag ? [[rgbCallback('⚙️ MultiWorker GitHub', 'ff_gh_menu')]] : []),
        [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
      ]), options);
    }

    clearPending(ctx.chat.id, ctx.from.id);
    const maxFileMb = Number(config.build?.maxUploadMb || 20);
    const promptMsgId = options.edit ? ctx.callbackQuery?.message?.message_id || null : null;

    const html = '<h2>📤 SIAP BUILD FLUTTER</h2>' +
      rich.table(
        ['Konfigurasi', 'Nilai'],
        [
          ['Target Mode', builder.MODE_LABELS[mode] || mode],
          ['Role', `${acct.roleDef.badge} ${acct.roleDef.name}`],
          ['Opsi Build', summarizeBuildOptions(ctx.from.id)],
          ['Format File', `.zip / .dart (maks ${maxFileMb >= 1000 ? '2 GB' : `${maxFileMb} MB`})`],
          ['Link Proyek', 'GitHub, GitLab, Bitbucket, Google Drive, Dropbox, ZIP URL']
        ]
      ) +
      '<br/><blockquote>Kirim file arsip proyek atau tempel link repository sekarang. Dependency &amp; konfigurasi Android akan diselaraskan otomatis.</blockquote>';

    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('⚙️ Opsi Build', 'ff_opts_menu'), rgbCallback('🔄 Ganti Mode', 'ff_build_menu')],
      [rgbCallback('❌ Batal', 'ff_build_cancel'), rgbCallback('⬅️ Menu Utama', 'menu')]
    ]);

    const res = await renderCard(ctx, html, keyboard, options);
    const trackedMsgId = promptMsgId || res?.message_id || null;
    setPending(ctx.chat.id, ctx.from.id, { kind: 'build', mode, promptMsgId: trackedMsgId });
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
      [rgbCallback('🔄 Refresh Antrian', 'ff_queue'), rgbCallback('🔨 Build Flutter', 'ff_build_menu')],
      [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  async function sendHistoryView(ctx, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);
    const rows = db.getBuildHistory(12, ownerFlag ? null : ctx.from.id);
    const formatStatus = (st) => {
      if (st === 'success') return '✅ Sukses';
      if (st === 'failed') return '❌ Gagal';
      if (st === 'cancelled') return '⛔ Batal';
      return '⏳ Antri';
    };
    const tableRows = rows.length
      ? rows.map((b) => [
          `#${b.id}`,
          `${b.appName || '-'} (${b.mode})`,
          formatStatus(b.status),
          b.duration || '-'
        ])
      : [['-', 'Belum ada riwayat build', '-', '-']];

    const html = '<h2>📜 RIWAYAT BUILD</h2>' +
      rich.table(['ID', 'Proyek', 'Status', 'Durasi'], tableRows);

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🔨 Build Baru', 'ff_build_menu'), rgbCallback('📊 Antrian', 'ff_queue')],
      [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  // =========================================================
  // INFRASTRUCTURE, TOOLS, BUILD OPTIONS, INSPECTOR, PROFILE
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

    const blockLines = [
      '<b>🤖 Bot Info</b>',
      `• Nama     : ${rich.esc(config.botName || 'FlutterForge Bot')}`,
      `• Status   : ${maintOn ? '🟡 Maintenance Guard' : '🟢 Online / Aktif'}`,
      `• Uptime   : ${rich.esc(uptimeStr)}`,
      `• User DB  : ${totalUsers} pengguna`,
      `• Riwayat  : ${globalStats.totalSuccess} sukses · ${globalStats.totalFailed} gagal (${globalStats.successRate}%)`,
      '',
      '<b>📊 Queue Engine</b>',
      `• Menunggu : ${snap.waiting.length}`,
      `• Staging  : ${snap.stagingCount || 0}`,
      `• Building : ${snap.buildingCount || 0} (kapasitas ${snap.maxConcurrent} slot · ${healthyWorkers}/${snap.workers.length} worker)`,
      '',
      '<b>☁️ Runtime Server</b>',
      `• Ping API : ${pingMs > 0 ? `${pingMs}ms — ${pingBadge}` : '🟢 Lokal Aktif'}`,
      `• OS       : ${rich.esc(os.platform())} ${rich.esc(os.release())} (${rich.esc(os.arch())})`,
      `• CPU      : ${rich.esc(cpuModel)} (${cpuCores} Core)`,
      `• Load     : ${loadPct}% (${load1.toFixed(2)})`,
      `• RAM      : ${formatBytes(usedMem)} / ${formatBytes(totalMem)} (${ramPct}%)`,
      ...(disk ? [`• Storage  : ${rich.esc(disk.text)}`] : []),
      '',
      `🕒 ${rich.esc(formatWibTime())}`
    ];

    const html = '<h2>⚙️ INFRASTRUKTUR SERVER</h2>' +
      `<blockquote>${blockLines.join('\n')}</blockquote>`;

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🔄 Refresh', 'ff_infra'), rgbCallback('📊 Antrian', 'ff_queue')],
      [rgbCallback('🛠 Tools Menu', 'ff_tools'), rgbCallback('⬅️ Menu Utama', 'menu')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  async function sendToolsMenu(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const html = '<h2>🛠 TOOLS &amp; KONFIGURASI</h2>' +
      '<blockquote>Alat bantu inspeksi proyek sebelum build, pengaturan flag Flutter, pemantauan server, dan profil akun.</blockquote>' +
      rich.table(
        ['Fitur', 'Kegunaan'],
        [
          ['🔍 Pre-Flight Inspector', 'Analisis pubspec, SDK, & Android Gradle sebelum build'],
          ['⚙️ Opsi Build', summarizeBuildOptions(ctx.from.id)],
          ['📊 Infrastruktur Server', 'Cek ping API, antrian live, CPU, RAM, & worker'],
          ['👤 Profil Saya', 'Ringkasan statistik & konfigurasi build kamu']
        ]
      );

    const kb = Markup.inlineKeyboard([
      [rgbCallback('🔍 Inspect Proyek', 'ff_inspect'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu')],
      [rgbCallback('📊 Infrastruktur', 'ff_infra'), rgbCallback('👤 Profil Saya', 'ff_profile')],
      [rgbCallback('📊 Antrian Build', 'ff_queue'), rgbCallback('📜 History Build', 'ff_history')],
      [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  async function sendBuildOptionsMenu(ctx, options = {}) {
    const opts = getBuildOptions(ctx.from.id);
    const html = '<h2>⚙️ OPSI BUILD FLUTTER</h2>' +
      '<blockquote>Atur channel Flutter dan flag kompilasi sebelum mengirim proyek. Pengaturan berlaku otomatis pada build berikutnya.</blockquote>' +
      rich.table(
        ['Opsi', 'Status Saat Ini'],
        [
          ['Flutter Channel', opts.channel.toUpperCase()],
          ['No Tree-Shake Icons', opts.noTreeShakeIcons ? '✅ Aktif (anti-error icon font)' : '➖ Nonaktif'],
          ['Target ARM64 Only', opts.arm64Only ? '✅ Aktif (ukuran APK lebih kecil)' : '➖ Universal'],
          ['Obfuscate Code', opts.obfuscate ? '✅ Aktif (--obfuscate)' : '➖ Nonaktif'],
          ['Product Flavor', opts.flavor ? opts.flavor : '➖ Default']
        ]
      );

    const kb = Markup.inlineKeyboard([
      [
        rgbCallback(`${opts.channel === 'stable' ? '● ' : ''}Stable`, 'ff_opt_ch_stable'),
        rgbCallback(`${opts.channel === 'beta' ? '● ' : ''}Beta`, 'ff_opt_ch_beta'),
        rgbCallback(`${opts.channel === 'master' ? '● ' : ''}Master`, 'ff_opt_ch_master')
      ],
      [
        rgbCallback(`TreeShake: ${opts.noTreeShakeIcons ? 'OFF' : 'ON'}`, 'ff_opt_treeshake'),
        rgbCallback(`ARM64: ${opts.arm64Only ? 'ON' : 'OFF'}`, 'ff_opt_arm64')
      ],
      [
        rgbCallback(`Obfuscate: ${opts.obfuscate ? 'ON' : 'OFF'}`, 'ff_opt_obfuscate'),
        rgbCallback('🏷 Set Flavor', 'ff_opt_flavor')
      ],
      [rgbCallback('♻️ Reset Default', 'ff_opt_reset'), rgbCallback('🔨 Ke Menu Build', 'ff_build_menu')],
      [rgbCallback('⬅️ Tools Menu', 'ff_tools')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  async function sendInspectPrompt(ctx, options = {}) {
    clearPending(ctx.chat.id, ctx.from.id);
    const promptMsgId = options.edit ? ctx.callbackQuery?.message?.message_id || null : null;
    const html = '<h2>🔍 PRE-FLIGHT INSPECTOR</h2>' +
      '<blockquote>Kirim file proyek <b>.zip</b> / <b>.dart</b> atau tempel link repo untuk menganalisis struktur Flutter, versi SDK, package, dan potensi error Gradle sebelum proses build dijalankan.</blockquote>';
    const kb = Markup.inlineKeyboard([
      [rgbCallback('❌ Batal', 'ff_tools'), rgbCallback('⬅️ Menu Utama', 'menu')]
    ]);
    const res = await renderCard(ctx, html, kb, options);
    setPending(ctx.chat.id, ctx.from.id, { kind: 'inspect', promptMsgId: promptMsgId || res?.message_id || null });
    return res;
  }

  async function renderProjectInspectCard(ctx, info, sourceLabel, existingMsgId = null, quickPayload = null) {
    const warnText = info.warnings.length
      ? info.warnings.map((w) => `• ${rich.esc(w)}`).join('\n')
      : '• Tidak ditemukan masalah konfigurasi kritikal. Siap dibuild.';

    const html = '<h2>🔍 HASIL INSPEKSI PROYEK</h2>' +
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
          [rgbCallback('🚀 Build Release', 'ff_qbuild_release'), rgbCallback('🐞 Build Debug', 'ff_qbuild_debug')],
          [rgbCallback('📦 Build AAB', 'ff_qbuild_aab'), rgbCallback('🌐 Web ZIP', 'ff_qbuild_web')],
          [rgbCallback('⚙️ Opsi Build', 'ff_opts_menu'), rgbCallback('⬅️ Menu Utama', 'menu')]
        ])
      : Markup.inlineKeyboard([
          [rgbCallback('🔍 Inspect Lagi', 'ff_inspect'), rgbCallback('⬅️ Tools Menu', 'ff_tools')]
        ]);

    if (existingMsgId && await rich.edit(ctx.chat.id, existingMsgId, { richHtml: html, keyboard: kb })) {
      return null;
    }
    return rich.send(ctx.chat.id, {
      richHtml: html,
      keyboard: kb,
      replyTo: ctx.message?.message_id
    });
  }

  async function sendProfileView(ctx, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);
    const acct = db.getUserAccount(ctx.from.id, ownerFlag);
    const total = Number(acct.totalBuilds || 0);
    const ok = Number(acct.successBuilds || 0);
    const fail = Number(acct.failedBuilds || 0);
    const finished = ok + fail;
    const rate = finished > 0 ? ((ok / finished) * 100).toFixed(1) : '100.0';

    const html = '<h2>👤 PROFIL PENGGUNA</h2>' +
      rich.table(
        ['Informasi Akun', 'Nilai'],
        [
          ['Username', getDisplayUsername(ctx)],
          ['User ID', String(ctx.from.id)],
          ['Role', `${acct.roleDef.badge} ${acct.roleDef.name}`],
          ['Total Build', String(total)],
          ['Sukses / Gagal', `${ok} sukses · ${fail} gagal (${rate}%)`],
          ['Opsi Build Aktif', summarizeBuildOptions(ctx.from.id)]
        ]
      ) +
      '<br/><blockquote>Seluruh fitur cloud build tersedia gratis tanpa batas harian.</blockquote>';

    const kb = Markup.inlineKeyboard([
      [rgbCallback('⚙️ Opsi Build', 'ff_opts_menu'), rgbCallback('📜 History Build', 'ff_history')],
      [rgbCallback('🛠 Tools Menu', 'ff_tools'), rgbCallback('⬅️ Menu Utama', 'menu')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  // =========================================================
  // OWNER PANELS: MULTI-WORKER GITHUB, NOTIFICATIONS, MEMBERS
  // =========================================================
  async function sendGithubMenu(ctx, options = {}) {
    if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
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

    const html = '<h2>⚙️ MULTIWORKER GITHUB</h2>' +
      rich.table(['No', 'Akun', 'Repo', 'Slot', 'Status'], tableRows) +
      `<br/><blockquote>Total kapasitas paralel: <b>${snap.maxConcurrent}</b> build (${snap.maxPerWorker} slot/worker). Repo build dibuat saat proses berjalan dan dihapus otomatis setelah selesai.\n` +
      '<b>Command Khusus Owner:</b>\n' +
      '<code>/setgithub &lt;token&gt;</code> — set worker utama\n' +
      '<code>/addworker &lt;token&gt;</code> — tambah worker baru\n' +
      '<code>/delworker &lt;no|username&gt;</code> — hapus worker\n' +
      '<code>/setconcurrency &lt;1-20&gt;</code> — atur slot per worker\n' +
      '<code>/setuprepo [nama_repo]</code> — sync repo worker</blockquote>';

    const rows = [
      [rgbCallback('🔑 Set Worker Utama', 'ff_gh_prompt'), rgbCallback('➕ Tambah Worker', 'ff_gh_add')],
      [rgbCallback('🔄 Sync Semua Worker', 'ff_gh_sync'), rgbCallback('⬅️ Owner Menu', 'owner_menu')]
    ];
    if (workers.length > 0) {
      const delBtns = workers.slice(0, 4).map((w) => rgbCallback(`🗑️ Hapus #${w.index}`, `ff_gh_del_${w.index}`));
      rows.splice(1, 0, delBtns);
    }

    return renderCard(ctx, html, Markup.inlineKeyboard(rows), options);
  }

  async function sendNotifMenu(ctx, options = {}) {
    if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
    const settings = db.getSettings();
    const ch = db.getNotifyChannelId() || 'Belum diset';
    const n = settings.notif || {};

    const html = '<h2>🔔 NOTIFIKASI CHANNEL</h2>' +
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
      [rgbCallback(`Antri: ${n.queued ? 'ON' : 'OFF'}`, 'ff_nt_queued'), rgbCallback(`Progress %: ${n.progress ? 'ON' : 'OFF'}`, 'ff_nt_progress')],
      [rgbCallback(`Sukses: ${n.success ? 'ON' : 'OFF'}`, 'ff_nt_success'), rgbCallback('📢 Set Channel ID', 'ff_ch_prompt')],
      [rgbCallback('⬅️ Owner Menu', 'owner_menu')]
    ]);
    return renderCard(ctx, html, kb, options);
  }

  async function sendUserListMenu(ctx, page = 1, options = {}) {
    if (!isOwner(ctx.from.id)) return renderCard(ctx, '❌ Menu ini khusus owner.', backToMenuKeyboard(), options);
    const allUsers = Object.keys(db.getAllUsers() || {});
    if (!allUsers.length) {
      return renderCard(ctx, '<h2>👥 LIST MEMBER</h2><blockquote>Belum ada member yang tercatat.</blockquote>', Markup.inlineKeyboard([[rgbCallback('⬅️ Owner Menu', 'owner_menu')]]), options);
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
    if (current > 1) nav.push(rgbCallback('⬅️ Prev', `ff_user_list_${current - 1}`));
    if (current < totalPages) nav.push(rgbCallback('Next ➡️', `ff_user_list_${current + 1}`));

    const kb = Markup.inlineKeyboard([
      ...(nav.length ? [nav] : []),
      [rgbCallback('⬅️ Owner Menu', 'owner_menu')]
    ]);

    const html = `<h2>👥 LIST MEMBER (${allUsers.length}) · Hal ${current}/${totalPages}</h2>` +
      rich.table(['User ID', 'Username', 'Role', 'Total Build'], tableRows);

    return renderCard(ctx, html, kb, options);
  }

  async function applyChannelSetting(ctx, rawCh, promptMsgId = null) {
    if (!isOwner(ctx?.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Menu ini khusus owner.</blockquote>', backToMenuKeyboard());
    const chId = String(rawCh || '').trim();
    if (!chId) return sendNotifMenu(ctx);
    let chatTitle = '';
    try {
      const chatInfo = await ctx.telegram.getChat(chId);
      chatTitle = chatInfo?.title ? ` (${chatInfo.title})` : '';
    } catch (err) {
      const errHtml = `<h2>⚠️ CHANNEL TIDAK DAPAT DIAKSES</h2><blockquote>Pastikan ID/username channel <code>${rich.esc(chId)}</code> benar dan bot sudah menjadi admin di channel tersebut.\nDetail: ${rich.esc(err.message)}</blockquote>`;
      const kb = Markup.inlineKeyboard([[rgbCallback('🔔 Kelola Notif', 'ff_notif_menu')]]);
      if (promptMsgId && await rich.edit(ctx.chat.id, promptMsgId, { richHtml: errHtml, keyboard: kb })) return null;
      return renderCard(ctx, errHtml, kb);
    }
    db.updateSettings({ notifyChannelId: chId });
    const okHtml = `<h2>✅ CHANNEL TERSIMPAN</h2><blockquote>Channel notifikasi diatur ke <code>${rich.esc(chId)}</code>${rich.esc(chatTitle)}.</blockquote>`;
    const kb = Markup.inlineKeyboard([[rgbCallback('🔔 Kelola Notif', 'ff_notif_menu')]]);
    if (promptMsgId && await rich.edit(ctx.chat.id, promptMsgId, { richHtml: okHtml, keyboard: kb })) return null;
    return renderCard(ctx, okHtml, kb);
  }

  // =========================================================
  // CALLBACK ACTIONS
  // =========================================================
  bot.action('ff_build_menu', async (ctx) => { await safeAnswer(ctx); return sendBuildMenu(ctx, { edit: true }); });
  bot.action('ff_infra', async (ctx) => { await safeAnswer(ctx, 'Infrastruktur diperbarui'); return sendInfraView(ctx, { edit: true }); });
  bot.action('ff_tools', async (ctx) => { await safeAnswer(ctx); return sendToolsMenu(ctx, { edit: true }); });
  bot.action('ff_profile', async (ctx) => { await safeAnswer(ctx); return sendProfileView(ctx, { edit: true }); });
  bot.action('ff_inspect', async (ctx) => { await safeAnswer(ctx); return sendInspectPrompt(ctx, { edit: true }); });
  bot.action('ff_opts_menu', async (ctx) => { await safeAnswer(ctx); return sendBuildOptionsMenu(ctx, { edit: true }); });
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
  bot.action('ff_opt_arm64', async (ctx) => {
    const next = !getBuildOptions(ctx.from.id).arm64Only;
    setBuildOptions(ctx.from.id, { arm64Only: next });
    await safeAnswer(ctx, `ARM64 Only: ${next ? 'ON' : 'OFF'}`);
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_opt_obfuscate', async (ctx) => {
    const next = !getBuildOptions(ctx.from.id).obfuscate;
    setBuildOptions(ctx.from.id, { obfuscate: next });
    await safeAnswer(ctx, `Obfuscate: ${next ? 'ON' : 'OFF'}`);
    return sendBuildOptionsMenu(ctx, { edit: true });
  });
  bot.action('ff_opt_flavor', async (ctx) => {
    setPending(ctx.chat.id, ctx.from.id, { kind: 'setflavor', promptMsgId: ctx.callbackQuery?.message?.message_id || null });
    await safeAnswer(ctx);
    return renderCard(
      ctx,
      '<h2>🏷 SET PRODUCT FLAVOR</h2><blockquote>Kirim nama flavor Android (contoh: <code>prod</code>, <code>staging</code>) atau ketik <code>clear</code> untuk menghapus.</blockquote>',
      Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_opts_menu')]]),
      { edit: true }
    );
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
      const label = fileMeta.kind === 'remote' ? (fileMeta.remoteSource?.appName || 'proyek link') : fileMeta.fileName;
      if (existingMsgId) {
        await rich.edit(ctx.chat.id, existingMsgId, {
          richHtml: `<h2>⏳ MENYIAPKAN BUILD</h2><blockquote>Memproses <b>${rich.esc(label)}</b> (${builder.MODE_LABELS[mode] || mode})...</blockquote>`
        }).catch(() => {});
      }
      if (fileMeta.kind === 'remote' && fileMeta.remoteSource) {
        await builder.enqueueBuild({
          userId: ctx.from.id,
          username: getDisplayUsername(ctx),
          chatId: ctx.chat.id,
          replyToMessageId: fileMeta.replyToMessageId,
          existingMsgId,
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
    return renderCard(ctx, '<h2>❌ DIBATALKAN</h2><blockquote>Sesi upload build dibatalkan.</blockquote>', backToMenuKeyboard(), { edit: true });
  });
  bot.action(/^ff_cbuild_([A-Za-z0-9]+)$/, async (ctx) => {
    const res = await builder.cancelBuild(ctx.match[1], ctx.from.id, isOwner(ctx.from.id));
    if (!res.ok) return safeAnswer(ctx, res.reason || 'Tidak dapat membatalkan');
    return safeAnswer(ctx, 'Build dibatalkan');
  });
  bot.action('ff_queue', async (ctx) => { await safeAnswer(ctx, 'Antrian diperbarui'); return sendQueueView(ctx, { edit: true }); });
  bot.action('ff_history', async (ctx) => { await safeAnswer(ctx); return sendHistoryView(ctx, { edit: true }); });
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
    setPending(ctx.chat.id, ctx.from.id, { kind: 'setgithub', promptMsgId: ctx.callbackQuery?.message?.message_id || null });
    await safeAnswer(ctx);
    return renderCard(ctx, '<h2>🔑 SET GITHUB WORKER UTAMA</h2><blockquote>Kirim Personal Access Token GitHub kamu sekarang (scope <b>repo</b>, <b>workflow</b>, <b>delete_repo</b>). Pesan token langsung dihapus demi keamanan.</blockquote>', Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_gh_menu')]]), { edit: true });
  });

  bot.action('ff_gh_add', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    setPending(ctx.chat.id, ctx.from.id, { kind: 'addworker', promptMsgId: ctx.callbackQuery?.message?.message_id || null });
    await safeAnswer(ctx);
    return renderCard(ctx, '<h2>➕ TAMBAH WORKER GITHUB</h2><blockquote>Kirim token GitHub akun baru (scope <b>repo</b>, <b>workflow</b>, <b>delete_repo</b>) untuk menambah kapasitas paralel MultiWorker.</blockquote>', Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_gh_menu')]]), { edit: true });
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
    return renderCard(ctx, html, Markup.inlineKeyboard([[rgbCallback('⬅️ MultiWorker', 'ff_gh_menu')]]), { edit: true });
  });

  bot.action('ff_notif_menu', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    await safeAnswer(ctx);
    return sendNotifMenu(ctx, { edit: true });
  });
  bot.action('ff_ch_prompt', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return safeAnswer(ctx, '❌ Menu ini khusus owner.', true);
    setPending(ctx.chat.id, ctx.from.id, { kind: 'setchannel', promptMsgId: ctx.callbackQuery?.message?.message_id || null });
    await safeAnswer(ctx);
    return renderCard(ctx, '<h2>📢 SET NOTIFICATION CHANNEL</h2><blockquote>Kirim ID channel target sekarang (contoh: <code>-1001234567890</code>). Pastikan bot sudah menjadi admin di channel tersebut.</blockquote>', Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_notif_menu')]]), { edit: true });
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
  bot.command('history', (ctx) => sendHistoryView(ctx));
  bot.command('infra', (ctx) => sendInfraView(ctx));
  bot.command('status', (ctx) => sendInfraView(ctx));
  bot.command('tools', (ctx) => sendToolsMenu(ctx));
  bot.command('inspect', (ctx) => sendInspectPrompt(ctx));
  bot.command('profile', (ctx) => sendProfileView(ctx));
  bot.command('maintenance', (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const arg = String(ctx.message?.text || '').trim().split(/\s+/)[1]?.toLowerCase();
    const cur = Boolean(db.getSettings().maintenanceMode);
    const next = arg === 'on' || arg === 'true' ? true : (arg === 'off' || arg === 'false' ? false : !cur);
    db.updateSettings({ maintenanceMode: next });
    return renderCard(
      ctx,
      `<h2>🚦 MAINTENANCE MODE: ${next ? 'AKTIF' : 'NONAKTIF'}</h2><blockquote>${next ? 'Build baru dari user sementara ditahan tanpa mengganggu proses yang sedang berjalan.' : 'Server kembali menerima permintaan build dari seluruh pengguna.'}</blockquote>`,
      ownerMenuKeyboard()
    );
  });
  bot.command('listusers', (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    return sendUserListMenu(ctx, 1);
  });
  bot.command('workers', (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    return sendGithubMenu(ctx);
  });

  bot.command('cancelbuild', async (ctx) => {
    const id = String(ctx.message.text || '').trim().split(/\s+/)[1];
    if (!id) return renderCard(ctx, '<h2>ℹ️ FORMAT</h2><blockquote>Gunakan <code>/cancelbuild &lt;BUILD_ID&gt;</code>.</blockquote>');
    const res = await builder.cancelBuild(id, ctx.from.id, isOwner(ctx.from.id));
    if (!res.ok) return renderCard(ctx, `<h2>⚠️ GAGAL MEMBATALKAN</h2><blockquote>${rich.esc(res.reason)}</blockquote>`);
    return renderCard(ctx, `<h2>⛔ BUILD DIBATALKAN</h2><blockquote>Build <code>#${rich.esc(res.job.id)}</code> telah dibatalkan (${res.phase}).</blockquote>`, backToMenuKeyboard());
  });

  bot.command('setgithub', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const token = String(ctx.message.text || '').trim().split(/\s+/).slice(1).join(' ').trim();
    try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
    if (!token) return sendGithubMenu(ctx);
    return applyWorkerToken(ctx, token, true);
  });

  bot.command('addworker', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const token = String(ctx.message.text || '').trim().split(/\s+/).slice(1).join(' ').trim();
    try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
    if (!token) return renderCard(ctx, 'Format: <code>/addworker &lt;GITHUB_TOKEN&gt;</code>', Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu')]]));
    return applyWorkerToken(ctx, token, false);
  });

  bot.command('delworker', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const key = String(ctx.message.text || '').trim().split(/\s+/)[1];
    if (!key) return renderCard(ctx, 'Format: <code>/delworker &lt;nomor|username&gt;</code>', Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu')]]));
    const removed = db.removeGithubWorker(key);
    if (!removed) return renderCard(ctx, '❌ Worker tidak ditemukan.', Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu')]]));
    return renderCard(ctx, `✅ Worker <b>${rich.esc(removed.login || removed.id)}</b> berhasil dihapus.`, Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu')]]));
  });

  bot.command('setconcurrency', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const n = Number(String(ctx.message.text || '').trim().split(/\s+/)[1]);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      return renderCard(ctx, 'Format: <code>/setconcurrency &lt;1-20&gt;</code> (jumlah build paralel per worker)');
    }
    db.updateSettings({ maxPerWorker: n });
    builder.pumpQueue();
    const snap = builder.getQueueSnapshot();
    return renderCard(ctx, `✅ Kapasitas per worker diatur ke <b>${n}</b> slot. Total kapasitas saat ini: <b>${snap.maxConcurrent}</b> build paralel.`, Markup.inlineKeyboard([[rgbCallback('⚙️ MultiWorker', 'ff_gh_menu')]]));
  });

  bot.command('setuprepo', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const repoArg = String(ctx.message.text || '').trim().split(/\s+/)[1];
    if (repoArg) db.updateSettings({ githubRepo: repoArg.trim() });
    const workers = db.getGithubWorkers();
    if (!workers.length) return renderCard(ctx, '❌ Belum ada worker. Jalankan <code>/setgithub &lt;token&gt;</code> dulu.');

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
    return renderCard(ctx, '<h2>✅ SYNC REPO WORKER</h2>' + rich.table(['Worker', 'Repo', 'Status'], rows), Markup.inlineKeyboard([[rgbCallback('🔨 Test Build', 'ff_build_menu')]]));
  });

  async function presentRemoteModeChoice(ctx, remoteSource) {
    if (db.getSettings().maintenanceMode && !isOwner(ctx.from.id)) {
      return rich.send(ctx.chat.id, {
        richHtml: '<h2>🚦 SERVER SEDANG MAINTENANCE</h2><blockquote>Server build sedang dalam mode jeda pemeliharaan agar proses aktif tetap stabil. Silakan coba beberapa menit lagi.</blockquote>',
        replyTo: ctx.message?.message_id
      });
    }
    const healthyWorkers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!healthyWorkers.length) {
      const msg = isOwner(ctx.from.id)
        ? 'Belum ada GitHub Worker aktif. Jalankan <code>/setgithub &lt;token&gt;</code> dulu sebelum build.'
        : 'Server build sedang belum aktif. Silakan hubungi owner bot.';
      return rich.send(ctx.chat.id, {
        richHtml: `<h2>⚠️ SERVER BUILD BELUM SIAP</h2><blockquote>${msg}</blockquote>`,
        replyTo: ctx.message?.message_id
      });
    }

    const html = '<h2>🔗 LINK PROYEK DITERIMA</h2>' +
      rich.table(
        ['Sumber Proyek', 'Nilai'],
        [
          ['Nama Proyek', remoteSource.appName],
          ['Tipe Sumber', remoteSource.kind.toUpperCase()],
          ['Opsi Build', summarizeBuildOptions(ctx.from.id)]
        ]
      ) +
      '<br/><blockquote>Pilih target output di bawah untuk memulai proses build.</blockquote>';

    const sent = await rich.send(ctx.chat.id, {
      richHtml: html,
      keyboard: Markup.inlineKeyboard([
        [rgbCallback('🐞 Debug APK', 'ff_qbuild_debug'), rgbCallback('🚀 Release APK', 'ff_qbuild_release')],
        [rgbCallback('📦 App Bundle (AAB)', 'ff_qbuild_aab'), rgbCallback('⚡ Split APK', 'ff_qbuild_split-apk')],
        [rgbCallback('🌐 Flutter Web (ZIP)', 'ff_qbuild_web'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu')],
        [rgbCallback('❌ Batal', 'ff_build_cancel')]
      ]),
      replyTo: ctx.message?.message_id
    });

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
        backToMenuKeyboard()
      );
    }
    try {
      const parsed = normalizer.parseRemoteSource(urlArg);
      if (!parsed) {
        return renderCard(ctx, '<h2>⚠️ LINK TIDAK VALID</h2><blockquote>Masukkan URL <code>https://...</code> yang valid.</blockquote>', backToMenuKeyboard());
      }
      return await presentRemoteModeChoice(ctx, parsed);
    } catch (err) {
      return renderCard(ctx, `<h2>⚠️ LINK DITOLAK</h2><blockquote>${rich.esc(err.message)}</blockquote>`, backToMenuKeyboard());
    }
  });

  bot.command('setchannel', async (ctx) => {
    if (!isOwner(ctx.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Command ini khusus owner.</blockquote>', backToMenuKeyboard());
    const chId = String(ctx.message.text || '').trim().split(/\s+/)[1];
    return applyChannelSetting(ctx, chId);
  });

  async function applyWorkerToken(ctx, token, replacePrimary = true, promptMsgId = null) {
    if (!isOwner(ctx?.from?.id)) return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Fitur ini khusus owner.</blockquote>', backToMenuKeyboard());
    let statusMsgId = promptMsgId;
    const waitHtml = '<h2>⏳ MEMVERIFIKASI WORKER</h2><blockquote>Memeriksa token GitHub &amp; menyiapkan repository build otomatis...</blockquote>';
    if (statusMsgId) {
      const ok = await rich.edit(ctx.chat.id, statusMsgId, { richHtml: waitHtml }).catch(() => false);
      if (!ok) statusMsgId = null;
    }
    if (!statusMsgId) {
      const sent = await rich.send(ctx.chat.id, { richHtml: waitHtml });
      statusMsgId = sent?.message_id || null;
    }

    try {
      const user = await github.verifyToken(token);
      const worker = db.addGithubWorker({ token, login: user.login, replacePrimary });
      const info = await github.ensureBuildRepo({ forceSyncWorkflow: true, token: worker.token, repoName: worker.repo });
      db.updateWorkerMeta(worker.id, { login: info.owner, repo: info.repo, healthy: true });
      builder.pumpQueue();

      const snap = builder.getQueueSnapshot();
      const html = `<h2>✅ ${replacePrimary ? 'WORKER UTAMA' : 'WORKER BARU'} SIAP</h2>` +
        rich.table(
          ['Komponen', 'Status'],
          [
            ['Akun Worker', `@${info.owner}`],
            ['Repository', `${info.owner}/${info.repo} (${info.created ? 'Baru Dibuat' : 'Aktif'})`],
            ['Total Worker', `${snap.workers.length} worker (${snap.maxConcurrent} slot paralel)`]
          ]
        );

      return rich.edit(ctx.chat.id, statusMsgId, {
        richHtml: html,
        keyboard: Markup.inlineKeyboard([
          [rgbCallback('⚙️ MultiWorker', 'ff_gh_menu'), rgbCallback('🔨 Mulai Build', 'ff_build_menu')]
        ])
      });
    } catch (err) {
      return rich.edit(ctx.chat.id, statusMsgId, {
        richHtml: `<h2>❌ TOKEN WORKER TIDAK VALID</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
        keyboard: Markup.inlineKeyboard([[rgbCallback('🔑 Coba Lagi', replacePrimary ? 'ff_gh_prompt' : 'ff_gh_add')]])
      });
    }
  }

  // =========================================================
  // UPLOAD / INPUT CAPTURE MIDDLEWARE
  // =========================================================
  bot.on('document', async (ctx, next) => {
    const doc = ctx.message?.document;
    if (!doc) return next();
    const st = getPending(ctx.chat?.id, ctx.from?.id);
    const fileName = String(doc.file_name || 'project.zip');
    const ext = path.extname(fileName).toLowerCase();
    const isPrivate = ctx.chat?.type === 'private';

    const maxUploadMb = Number(config.build?.maxUploadMb || 20);
    const maxUploadBytes = maxUploadMb * 1024 * 1024;
    const tooBigMsg = maxUploadMb >= 1000
      ? `Ukuran file (${formatBytes(doc.file_size || 0)}) melebihi batas maksimal 2 GB.`
      : `Ukuran file (${formatBytes(doc.file_size || 0)}) melebihi batas upload langsung Telegram (${maxUploadMb} MB). Kirim via link GitHub / Google Drive / Direct ZIP URL.`;

    if (st && st.kind === 'inspect') {
      if (ext !== '.zip' && ext !== '.dart') {
        await rich.send(ctx.chat.id, {
          richHtml: '<h2>⚠️ FORMAT FILE SALAH</h2><blockquote>Inspeksi hanya mendukung file <b>.zip</b> atau <b>.dart</b>.</blockquote>',
          replyTo: ctx.message.message_id
        });
        return;
      }
      if (doc.file_size && doc.file_size > maxUploadBytes) {
        await rich.send(ctx.chat.id, {
          richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${tooBigMsg}</blockquote>`,
          replyTo: ctx.message.message_id
        });
        return;
      }
      const existingMsgId = st.promptMsgId || null;
      clearPending(ctx.chat.id, ctx.from.id);
      if (existingMsgId) {
        await rich.edit(ctx.chat.id, existingMsgId, {
          richHtml: `<h2>🔍 MENGANALISIS PROYEK</h2><blockquote>Memeriksa struktur <b>${rich.esc(fileName)}</b> (${formatBytes(doc.file_size || 0)})...</blockquote>`
        }).catch(() => {});
      }
      try {
        await downloadTelegramAndInspect(ctx, {
          fileId: doc.file_id,
          fileName,
          fileSize: doc.file_size || 0,
          replyToMessageId: ctx.message.message_id,
          existingMsgId
        });
      } catch (err) {
        const errHtml = `<h2>❌ GAGAL MENGINSPEKSI FILE</h2><blockquote>${rich.esc(err.message)}</blockquote>`;
        if (existingMsgId && await rich.edit(ctx.chat.id, existingMsgId, { richHtml: errHtml, keyboard: backToMenuKeyboard() })) return;
        await rich.send(ctx.chat.id, { richHtml: errHtml, replyTo: ctx.message.message_id });
      }
      return;
    }

    if (!st || st.kind !== 'build') {
      if (!isPrivate || (ext !== '.zip' && ext !== '.dart')) return next();

      if (doc.file_size && doc.file_size > maxUploadBytes) {
        await rich.send(ctx.chat.id, {
          richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${tooBigMsg}</blockquote>`,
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

      const html = '<h2>📦 FILE PROYEK DITERIMA</h2>' +
        rich.table(
          ['Detail File', 'Nilai'],
          [
            ['Nama File', fileName],
            ['Ukuran', doc.file_size ? formatBytes(doc.file_size) : '-'],
            ['Opsi Build', summarizeBuildOptions(ctx.from.id)]
          ]
        ) +
        '<br/><blockquote>Pilih target output di bawah untuk memulai proses build.</blockquote>';

      const sent = await rich.send(ctx.chat.id, {
        richHtml: html,
        keyboard: Markup.inlineKeyboard([
          [rgbCallback('🐞 Debug APK', 'ff_qbuild_debug'), rgbCallback('🚀 Release APK', 'ff_qbuild_release')],
          [rgbCallback('📦 App Bundle (AAB)', 'ff_qbuild_aab'), rgbCallback('⚡ Split APK', 'ff_qbuild_split-apk')],
          [rgbCallback('🌐 Flutter Web (ZIP)', 'ff_qbuild_web'), rgbCallback('⚙️ Opsi Build', 'ff_opts_menu')],
          [rgbCallback('❌ Batal', 'ff_build_cancel')]
        ]),
        replyTo: ctx.message.message_id
      });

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

    if (doc.file_size && doc.file_size > maxUploadBytes) {
      await rich.send(ctx.chat.id, {
        richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${tooBigMsg}</blockquote>`,
        replyTo: ctx.message.message_id
      });
      return;
    }

    const existingMsgId = st.promptMsgId || null;
    clearPending(ctx.chat.id, ctx.from.id);

    if (existingMsgId) {
      await rich.edit(ctx.chat.id, existingMsgId, {
        richHtml: `<h2>⏳ MENGUNDUH FILE</h2><blockquote>Mengambil <b>${rich.esc(fileName)}</b> (${formatBytes(doc.file_size || 0)})...</blockquote>`
      }).catch(() => {});
    }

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
      // Auto-detect pasted repo/archive URL in private chat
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
        return renderCard(ctx, '<h2>⚠️ NAMA FLAVOR TIDAK VALID</h2><blockquote>Gunakan huruf, angka, <code>-</code>, atau <code>_</code> (maks 32 karakter).</blockquote>', Markup.inlineKeyboard([[rgbCallback('⚙️ Opsi Build', 'ff_opts_menu')]]));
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
        return renderCard(ctx, '<h2>❌ AKSES DITOLAK</h2><blockquote>Fitur ini khusus owner.</blockquote>', backToMenuKeyboard());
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

      if (st.promptMsgId) {
        await rich.edit(ctx.chat.id, st.promptMsgId, {
          richHtml: '<h2>📤 KIRIM FILE ATAU LINK PROYEK</h2><blockquote>Kirim dokumen <b>.zip</b> / <b>.dart</b>, atau tempel URL proyek.</blockquote>',
          keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batal', 'ff_build_cancel'), rgbCallback('🔄 Ganti Mode', 'ff_build_menu')]])
        }).catch(() => {});
        if (ctx.chat?.type === 'private') {
          try { await ctx.deleteMessage(ctx.message.message_id); } catch (_) {}
        }
      } else {
        await rich.send(ctx.chat.id, {
          richHtml: '<h2>📤 KIRIM FILE ATAU LINK PROYEK</h2><blockquote>Kirim dokumen <b>.zip</b> / <b>.dart</b>, atau tempel URL proyek.</blockquote>',
          replyTo: ctx.message.message_id
        });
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
