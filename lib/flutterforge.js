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
const { createBuilder, makeProgressBar, formatBytes } = require('./builder');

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

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of pendingInput) if (v.expires < now) pendingInput.delete(k);
    for (const [k, v] of pendingFiles) if (v.expires < now) pendingFiles.delete(k);
  }, 60 * 1000).unref();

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
        filePath: tmpDownloadPath,
        fileName
      });
    } finally {
      try { fs.rmSync(tmpDownloadPath, { force: true }); } catch (_) {}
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
      ['Antrian', healthyCount > 0 ? statusAntrian : 'Belum siap']
    ];

    const html = '<h2>🔨 BUILD FLUTTER</h2>' +
      '<blockquote>Pilih mode build lalu kirim file (.zip / .dart) atau link proyek (GitHub, Google Drive, ZIP URL).</blockquote>' +
      rich.table(['Informasi', 'Status'], rows);

    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('🐞 Build Debug', 'ff_mode_debug'), rgbCallback('🚀 Build Release', 'ff_mode_release')],
      [rgbCallback('📦 App Bundle (AAB)', 'ff_mode_aab'), rgbCallback('⚡ Split APK', 'ff_mode_split-apk')],
      [rgbCallback('📊 Antrian Build', 'ff_queue'), rgbCallback('📜 History Build', 'ff_history')],
      [rgbCallback('⬅️ Kembali ke Menu', 'menu')]
    ]);

    return renderCard(ctx, html, keyboard, options);
  }

  async function startModeUpload(ctx, mode, options = {}) {
    const ownerFlag = isOwner(ctx.from.id);
    const acct = db.getUserAccount(ctx.from.id, ownerFlag);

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

    const html = '<h2>📤 UPLOAD PROYEK FLUTTER</h2>' +
      rich.table(
        ['Konfigurasi', 'Nilai'],
        [
          ['Mode', builder.MODE_LABELS[mode] || mode],
          ['Role', `${acct.roleDef.badge} ${acct.roleDef.name}`],
          ['File', `.zip / .dart (maks ${maxFileMb >= 1000 ? '2 GB' : `${maxFileMb} MB`})`],
          ['Link Proyek', 'GitHub Repo, Google Drive, Dropbox, Direct .zip URL']
        ]
      ) +
      '<br/><blockquote>Kirim file atau tempel link proyek sekarang.</blockquote>';

    const keyboard = Markup.inlineKeyboard([
      [rgbCallback('❌ Batal', 'ff_build_cancel'), rgbCallback('🔄 Ganti Mode', 'ff_build_menu')],
      [rgbCallback('⬅️ Menu Utama', 'menu')]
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
  bot.action(/^ff_mode_(debug|release|aab|split-apk)$/, async (ctx) => {
    await safeAnswer(ctx, `Mode ${ctx.match[1].toUpperCase()}`);
    return startModeUpload(ctx, ctx.match[1], { edit: true });
  });
  bot.action(/^ff_qbuild_(debug|release|aab|split-apk)$/, async (ctx) => {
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
      const errHtml = `<h2>❌ GAGAL MEMPROSES PROYEK</h2><blockquote>${rich.esc(err.message)}</blockquote>`;
      if (existingMsgId && await rich.edit(ctx.chat.id, existingMsgId, { richHtml: errHtml, keyboard: backToMenuKeyboard() })) return;
      await renderCard(ctx, errHtml, backToMenuKeyboard());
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
          ['Tipe Sumber', remoteSource.kind.toUpperCase()]
        ]
      ) +
      '<br/><blockquote>Pilih mode build di bawah untuk memulai proses.</blockquote>';

    const sent = await rich.send(ctx.chat.id, {
      richHtml: html,
      keyboard: Markup.inlineKeyboard([
        [rgbCallback('🐞 Debug APK', 'ff_qbuild_debug'), rgbCallback('🚀 Release APK', 'ff_qbuild_release')],
        [rgbCallback('📦 App Bundle (AAB)', 'ff_qbuild_aab'), rgbCallback('⚡ Split APK', 'ff_qbuild_split-apk')],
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

    if (!st || st.kind !== 'build') {
      if (!isPrivate || (ext !== '.zip' && ext !== '.dart')) return next();

      if (doc.file_size && doc.file_size > maxUploadBytes) {
        await rich.send(ctx.chat.id, {
          richHtml: `<h2>⚠️ FILE TERLALU BESAR</h2><blockquote>${tooBigMsg}</blockquote>`,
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
            ['Ukuran', doc.file_size ? formatBytes(doc.file_size) : '-']
          ]
        ) +
        '<br/><blockquote>Pilih mode build di bawah untuk memulai proses.</blockquote>';

      const sent = await rich.send(ctx.chat.id, {
        richHtml: html,
        keyboard: Markup.inlineKeyboard([
          [rgbCallback('🐞 Debug APK', 'ff_qbuild_debug'), rgbCallback('🚀 Release APK', 'ff_qbuild_release')],
          [rgbCallback('📦 App Bundle (AAB)', 'ff_qbuild_aab'), rgbCallback('⚡ Split APK', 'ff_qbuild_split-apk')],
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
      const errHtml = `<h2>❌ GAGAL MEMPROSES FILE</h2><blockquote>${rich.esc(err.message)}</blockquote>`;
      const errKb = Markup.inlineKeyboard([[rgbCallback('🔄 Upload Ulang', `ff_mode_${st.mode}`)]]);
      if (existingMsgId && await rich.edit(ctx.chat.id, existingMsgId, { richHtml: errHtml, keyboard: errKb })) return;
      await rich.send(ctx.chat.id, {
        richHtml: errHtml,
        keyboard: errKb,
        replyTo: ctx.message.message_id
      });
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
        try {
          const parsed = normalizer.parseRemoteSource(raw);
          if (parsed) {
            const existingMsgId = st.promptMsgId || null;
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
              remoteSource: parsed
            });
          }
        } catch (err) {
          await rich.send(ctx.chat.id, {
            richHtml: `<h2>⚠️ LINK TIDAK VALID</h2><blockquote>${rich.esc(err.message)}</blockquote>`,
            replyTo: ctx.message.message_id
          });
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
