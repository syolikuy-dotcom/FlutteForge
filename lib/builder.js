'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Markup } = require('telegraf');
const config = require('../config');
const db = require('./db');
const rich = require('./rich');
const github = require('./github');
const normalizer = require('./normalizer');

const MODE_LABELS = {
  debug: '🐞 Debug APK',
  release: '🚀 Release APK',
  aab: '📦 App Bundle (AAB)',
  'split-apk': '⚡ Split APK (ABI)',
  web: '🌐 Flutter Web (ZIP)'
};

function makeProgressBar(percent, width = 12) {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((p / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))} ${p}%`;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDurationMs(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function formatWibTime(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date);
    const m = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${m.day}/${m.month}/${m.year}, ${m.hour}.${m.minute}.${m.second} WIB`;
  } catch (_) {
    return new Date().toISOString();
  }
}

function sanitizeBuildFlags(buildOptions = {}) {
  const flags = [];
  if (buildOptions.noTreeShakeIcons) flags.push('--no-tree-shake-icons');
  if (buildOptions.arm64Only) flags.push('--target-platform android-arm64');
  if (buildOptions.obfuscate) flags.push('--obfuscate --split-debug-info=/tmp/ff_dbg');
  const flavor = String(buildOptions.flavor || '').trim();
  if (/^[a-zA-Z0-9_-]{1,32}$/.test(flavor)) {
    flags.push(`--flavor ${flavor}`);
  }
  return flags.join(' ');
}

function safeRm(targetPath) {
  try { fs.rmSync(targetPath, { recursive: true, force: true }); } catch (_) {}
}

function buildSafeErrorCaption(job, summaryText, tailSnippet) {
  const stepLine = job.failedStep ? `⚠️ <b>Step:</b> ${rich.esc(job.failedStep)}\n` : '';
  const dur = job.startedAt ? formatDurationMs(Date.now() - job.startedAt) : '-';
  const header = `🔴 <b>BUILD GAGAL · #${rich.esc(job.id)}</b>\n\n` +
    `📱 <b>App:</b> ${rich.esc(job.appName || '-')}\n` +
    `⚙️ <b>Mode:</b> ${rich.esc(MODE_LABELS[job.mode] || job.mode)}\n` +
    stepLine +
    `⏱️ <b>Durasi:</b> ${rich.esc(dur)} • ${rich.esc(formatWibTime())}\n\n`;
  let raw = String(tailSnippet || summaryText || 'Build gagal.').trim();
  const maxEscapedLen = Math.max(120, 960 - header.length);
  while (raw.length > 40) {
    const candidate = `${header}<blockquote>${rich.esc(raw)}</blockquote>`;
    if (candidate.length <= 1000) return candidate;
    raw = raw.slice(Math.max(10, Math.floor(raw.length * 0.25)));
  }
  return `${header}<blockquote>${rich.esc(raw.slice(0, maxEscapedLen))}</blockquote>`.slice(0, 1000);
}

async function sendDocumentWithRetry(telegram, chatId, document, extra, attempts = 3) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await telegram.sendDocument(chatId, document, extra);
    } catch (err) {
      const retryAfter = Number(err?.response?.parameters?.retry_after || 0);
      if (retryAfter > 0 && i < attempts - 1) {
        await new Promise((r) => setTimeout(r, (retryAfter + 1) * 1000));
        continue;
      }
      if (i < attempts - 1 && /ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket/i.test(String(err?.message || ''))) {
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
        continue;
      }
      throw err;
    }
  }
  return null;
}

function splitFileToParts(filePath, outDir, baseName, partBytes = 45 * 1024 * 1024) {
  fs.mkdirSync(outDir, { recursive: true });
  const totalSize = fs.statSync(filePath).size;
  const totalParts = Math.max(1, Math.ceil(totalSize / partBytes));
  const padWidth = Math.max(3, String(totalParts).length);
  const parts = [];
  const buf = Buffer.alloc(1024 * 1024);
  const inFd = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    for (let i = 1; i <= totalParts; i += 1) {
      const partName = `${baseName}.${String(i).padStart(padWidth, '0')}`;
      const partPath = path.join(outDir, partName);
      const outFd = fs.openSync(partPath, 'w');
      let written = 0;
      try {
        while (written < partBytes && offset < totalSize) {
          const toRead = Math.min(buf.length, partBytes - written, totalSize - offset);
          const n = fs.readSync(inFd, buf, 0, toRead, offset);
          if (n <= 0) break;
          fs.writeSync(outFd, buf, 0, n);
          written += n;
          offset += n;
        }
      } finally {
        fs.closeSync(outFd);
      }
      parts.push({ file: partPath, name: partName, size: written, index: i, total: totalParts });
    }
  } finally {
    fs.closeSync(inFd);
  }
  return parts;
}

// =========================================================
// MULTI-WORKER BUILD QUEUE ORCHESTRATOR
// =========================================================
function createBuilder({ telegram, rgbCallback, isOwner }) {
  const waitingQueue = [];
  const runningJobs = new Map();
  const workerActive = new Map();
  const workerCooldown = new Map();
  const workerLocks = new Map();
  let pumping = false;

  normalizer.cleanupStaleWorkDirs();

  function withWorkerLock(workerId, fn) {
    const prev = workerLocks.get(workerId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.finally(() => {
      if (workerLocks.get(workerId) === tail) {
        workerLocks.delete(workerId);
      }
    });
    workerLocks.set(workerId, tail);
    return next;
  }

  const getMaxPerWorker = () => Math.max(1, Math.min(20, Number(db.getSettings().maxPerWorker || config.build?.maxPerWorker || 10)));

  function isWorkerReady(w) {
    if (!w || !w.healthy) return false;
    const until = Number(workerCooldown.get(w.id) || 0);
    if (until > Date.now()) return false;
    if (until > 0) workerCooldown.delete(w.id);
    return true;
  }

  function getWorkerPoolStatus() {
    const perWorker = getMaxPerWorker();
    const workers = db.getGithubWorkers();
    return workers.map((w) => ({
      ...w,
      active: Number(workerActive.get(w.id) || 0),
      capacity: perWorker,
      cooldownUntil: Number(workerCooldown.get(w.id) || 0)
    }));
  }

  function getTotalCapacity() {
    const healthyCount = db.getGithubWorkers().filter((w) => w.healthy).length;
    return healthyCount * getMaxPerWorker();
  }

  function pickAvailableWorker() {
    const perWorker = getMaxPerWorker();
    const candidates = db.getGithubWorkers()
      .filter(isWorkerReady)
      .map((w) => ({ ...w, active: Number(workerActive.get(w.id) || 0) }))
      .filter((w) => w.active < perWorker)
      .sort((a, b) => (a.active - b.active) || (a.index - b.index));
    return candidates[0] || null;
  }

  function getQueueSnapshot() {
    const pool = getWorkerPoolStatus();
    const totalCapacity = pool.filter((w) => w.healthy).length * getMaxPerWorker();
    const runningList = [...runningJobs.values()];
    const stagingCount = runningList.filter((j) => j.phase === 'staging' || j.phase === 'uploading').length;
    const buildingCount = runningList.filter((j) => j.phase !== 'staging' && j.phase !== 'uploading').length;
    return {
      maxConcurrent: totalCapacity,
      maxPerWorker: getMaxPerWorker(),
      workers: pool,
      stagingCount,
      buildingCount,
      running: runningList.map((j) => ({
        id: j.id,
        userId: j.userId,
        username: j.username,
        roleLabel: j.roleLabel,
        workerLabel: j.workerLabel || '-',
        mode: j.mode,
        appName: j.appName,
        phase: j.phase || 'building',
        percent: j.percent,
        stage: j.stage,
        startedAt: j.startedAt
      })),
      waiting: waitingQueue.map((j, idx) => ({
        position: idx + 1,
        id: j.id,
        userId: j.userId,
        username: j.username,
        roleLabel: j.roleLabel,
        mode: j.mode,
        appName: j.appName,
        queuedAt: j.queuedAt
      }))
    };
  }

  // Channel only receives queue, progress %, and success notifications (NEVER errors!)
  async function notifyChannel(flagKey, htmlBody, keyboard = null, editMessageId = null) {
    if (flagKey === 'failed') return null;
    const channelId = db.getNotifyChannelId();
    if (!channelId) return null;
    const settings = db.getSettings();
    if (settings.notif && settings.notif[flagKey] === false) return null;

    try {
      if (editMessageId) {
        await rich.edit(channelId, editMessageId, { richHtml: htmlBody, keyboard });
        return editMessageId;
      }
      const sent = await rich.send(channelId, { richHtml: htmlBody, keyboard });
      return sent?.message_id || null;
    } catch (err) {
      console.error('[CHANNEL NOTIF ERROR]', err?.message || err);
      return null;
    }
  }

  function renderBuildCardHtml(job, statusTitle, extraNotes = '') {
    const bar = makeProgressBar(job.percent);
    const rows = [
      ['Build ID', `#${job.id}`],
      ['Proyek', job.appName || '-'],
      ['Mode', MODE_LABELS[job.mode] || job.mode],
      ['User', `${job.username} (${job.roleLabel})`]
    ];
    if (job.workerLabel) {
      rows.push(['Server', job.workerLabel]);
    }
    rows.push(['Durasi', formatDurationMs(Date.now() - (job.startedAt || job.queuedAt))]);
    rows.push(['Waktu', formatWibTime()]);

    return `<h2>🔨 ${rich.esc(statusTitle)}</h2>` +
      `<blockquote><b>${rich.esc(bar)}</b>\n${rich.esc(job.stage)}</blockquote>` +
      rich.table(['Parameter', 'Detail'], rows) +
      (extraNotes && extraNotes !== job.stage ? `<br/><blockquote>${rich.esc(extraNotes)}</blockquote>` : '');
  }

  async function updateUserProgress(job, title, extraNotes = '', keyboard = null) {
    if (!job.userChatId || !job.userMsgId) return false;
    const html = renderBuildCardHtml(job, title, extraNotes);
    return rich.edit(job.userChatId, job.userMsgId, { richHtml: html, keyboard }).catch(() => false);
  }

  async function updateChannelProgress(job) {
    const html = renderBuildCardHtml(job, `BUILD PROGRESS · #${job.id}`);
    job.channelMsgId = await notifyChannel('progress', html, null, job.channelMsgId);
  }

  async function refreshQueuedUsers() {
    for (let i = 0; i < waitingQueue.length; i += 1) {
      const wJob = waitingQueue[i];
      const pos = i + 1;
      const newStage = `Menunggu slot worker (${runningJobs.size}/${getTotalCapacity()} aktif) · Antrian #${pos}`;
      if (wJob.stage !== newStage) {
        wJob.stage = newStage;
        await updateUserProgress(
          wJob,
          'ANTRIAN BUILD FLUTTER',
          `Semua slot worker sedang penuh. Build akan otomatis berjalan saat giliran #${pos} tiba.`,
          Markup.inlineKeyboard([
            [rgbCallback('📊 Antrian Build', 'ff_queue'), rgbCallback('❌ Batalkan', `ff_cbuild_${wJob.id}`)],
            [rgbCallback('⬅️ Menu Utama', 'menu')]
          ])
        );
      }
    }
  }

  async function cancelBuild(buildId, requesterId, isOwnerFlag = false) {
    const targetId = String(buildId || '').replace(/^#/, '').toUpperCase();
    const qIdx = waitingQueue.findIndex((j) => j.id === targetId);
    if (qIdx >= 0) {
      const job = waitingQueue[qIdx];
      if (!isOwnerFlag && String(job.userId) !== String(requesterId)) {
        return { ok: false, reason: 'Bukan build milik kamu.' };
      }
      waitingQueue.splice(qIdx, 1);
      job.status = 'cancelled';
      job.stage = 'Build dibatalkan sebelum dimulai.';
      job.finishedDelivery = true;
      safeRm(job.workDir);
      db.saveBuildHistory({
        id: job.id,
        status: 'cancelled',
        finishedAt: new Date().toISOString()
      });
      await updateUserProgress(
        job,
        'BUILD DIBATALKAN',
        'Antrian build dibatalkan.',
        Markup.inlineKeyboard([[rgbCallback('🔨 Build Baru', 'ff_build_menu'), rgbCallback('⬅️ Menu Utama', 'menu')]])
      );
      refreshQueuedUsers().catch(() => {});
      return { ok: true, job, phase: 'queued' };
    }

    const running = runningJobs.get(targetId);
    if (running) {
      if (!isOwnerFlag && String(running.userId) !== String(requesterId)) {
        return { ok: false, reason: 'Bukan build milik kamu.' };
      }
      running.cancelled = true;
      running.stage = 'Membatalkan proses build...';
      if (running.repoInfo && running.runId && running.workerToken) {
        await github.cancelWorkflowRun(running.repoInfo.owner, running.repoInfo.repo, running.runId, running.workerToken);
      }
      return { ok: true, job: running, phase: 'running' };
    }

    return { ok: false, reason: 'Build ID tidak ditemukan di antrian maupun proses berjalan.' };
  }

  async function enqueueBuild({
    userId,
    username,
    chatId,
    replyToMessageId,
    existingMsgId = null,
    mode,
    buildOptions = {},
    fileBuffer,
    filePath,
    fileName,
    remoteSource = null
  }) {
    const ownerFlag = isOwner(userId);
    const settings = db.getSettings();
    if (settings.maintenanceMode && !ownerFlag) {
      throw new Error('SERVER_BUSY:Server build sedang dalam mode jeda pemeliharaan agar proses aktif tetap stabil. Silakan coba beberapa menit lagi.');
    }
    const maxQueue = Number(config.build?.maxQueueSize || 100);
    if (waitingQueue.length >= maxQueue && !ownerFlag) {
      throw new Error('SERVER_BUSY:Beban antrian server sedang sangat padat. Supaya build yang sedang berjalan tidak terganggu, permintaan baru ditahan sebentar. Coba lagi 1–2 menit.');
    }

    const workers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!workers.length) {
      throw new Error(
        ownerFlag
          ? 'Belum ada GitHub Worker yang aktif. Setup lewat /setgithub <token>.'
          : 'Server build sedang belum aktif. Silakan hubungi owner.'
      );
    }

    const acct = db.getUserAccount(userId, ownerFlag);

    let prepared;
    let sourceType = 'file';
    if (remoteSource && remoteSource.url) {
      sourceType = 'remote';
      const workDir = path.join(os.tmpdir(), `ff-work-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
      fs.mkdirSync(workDir, { recursive: true });
      prepared = {
        appName: remoteSource.appName || 'flutter_remote_app',
        version: '1.0.0+1',
        workDir,
        projectDir: workDir
      };
    } else {
      prepared = normalizer.prepareProjectWorkspace({ fileBuffer, filePath, fileName });
    }

    const buildId = `FF${Date.now().toString(36).slice(-4).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const totalCap = getTotalCapacity();
    const isBusy = runningJobs.size >= totalCap || !pickAvailableWorker();
    const safeChannel = (config.build?.supportedChannels || ['stable', 'beta', 'master']).includes(buildOptions.channel)
      ? buildOptions.channel
      : '';
    const buildFlags = sanitizeBuildFlags(buildOptions);

    const job = {
      id: buildId,
      userId: String(userId),
      username: username || String(userId),
      roleKey: acct.effectiveRole,
      roleLabel: `${acct.roleDef.badge} ${acct.roleDef.name}`,
      ownerFlag,
      userChatId: chatId,
      userMsgId: existingMsgId || null,
      channelMsgId: null,
      workerId: null,
      workerLabel: '',
      workerToken: '',
      repoInfo: null,
      runId: null,
      cancelled: false,
      finishedDelivery: false,
      failedStep: '',
      phase: 'queued',
      mode,
      flutterChannel: safeChannel,
      buildFlags,
      sourceType,
      remoteSource,
      appName: prepared.appName,
      version: prepared.version,
      workDir: prepared.workDir,
      projectDir: prepared.projectDir,
      percent: 5,
      stage: isBusy ? 'Menunggu slot worker penuh...' : 'Mempersiapkan antrian build...',
      queuedAt: Date.now(),
      startedAt: null,
      status: 'queued'
    };

    // Owner gets priority ahead of queued regular users, otherwise FIFO
    waitingQueue.push(job);
    waitingQueue.sort((a, b) => (Number(b.ownerFlag) - Number(a.ownerFlag)) || (a.queuedAt - b.queuedAt));
    const position = waitingQueue.findIndex((j) => j.id === job.id) + 1;
    job.stage = isBusy
      ? `Slot penuh (${runningJobs.size}/${totalCap} aktif) · Antrian #${position}`
      : `Masuk antrian #${position} · Segera diproses...`;

    db.saveBuildHistory({
      id: job.id,
      userId: job.userId,
      username: job.username,
      role: job.roleKey,
      mode: job.mode,
      appName: job.appName,
      sourceType: job.sourceType,
      status: 'queued',
      queuedAt: new Date(job.queuedAt).toISOString()
    });

    const queueKeyboard = Markup.inlineKeyboard([
      [rgbCallback('📊 Lihat Antrian', 'ff_queue'), rgbCallback('❌ Batalkan', `ff_cbuild_${job.id}`)],
      [rgbCallback('⬅️ Menu Utama', 'menu')]
    ]);

    const extraNote = isBusy
      ? `Slot build sedang penuh (${runningJobs.size}/${totalCap}). Build kamu berada di antrian #${position} dan akan langsung berjalan otomatis.`
      : 'Build kamu segera diproses.';

    const initialHtml = renderBuildCardHtml(job, isBusy ? 'ANTRIAN BUILD' : 'MEMULAI BUILD FLUTTER', extraNote);
    let reused = false;
    if (existingMsgId) {
      reused = await rich.edit(chatId, existingMsgId, {
        richHtml: initialHtml,
        keyboard: queueKeyboard
      }).catch(() => false);
    }
    if (!reused) {
      const sent = await rich.send(chatId, {
        richHtml: initialHtml,
        keyboard: queueKeyboard,
        replyTo: replyToMessageId
      });
      job.userMsgId = sent?.message_id || null;
    }

    job.channelMsgId = await notifyChannel('queued', renderBuildCardHtml(job, `BUILD MASUK ANTRIAN #${position}`));

    pumpQueue();
    return { job, position };
  }

  function pumpQueue() {
    if (pumping) return;
    pumping = true;
    let startedAny = false;
    try {
      while (waitingQueue.length > 0) {
        const worker = pickAvailableWorker();
        if (!worker) break;

        const nextJob = waitingQueue.shift();
        if (!nextJob || nextJob.status !== 'queued') continue;

        nextJob.status = 'running';
        nextJob.workerId = worker.id;
        nextJob.workerToken = worker.token;
        nextJob.workerLabel = worker.login ? `Worker #${worker.index} (@${worker.login})` : `Worker #${worker.index}`;
        workerActive.set(worker.id, Number(workerActive.get(worker.id) || 0) + 1);
        runningJobs.set(nextJob.id, nextJob);
        startedAny = true;

        processJob(nextJob, worker).finally(() => {
          const cur = Number(workerActive.get(worker.id) || 1);
          const nextActive = Math.max(0, cur - 1);
          workerActive.set(worker.id, nextActive);
          runningJobs.delete(nextJob.id);
          safeRm(nextJob.workDir);
          pumpQueue();

          const afterPumpActive = Number(workerActive.get(worker.id) || 0);
          const canCleanupRepo = nextJob.finishedDelivery === true &&
            ['success', 'failed', 'cancelled'].includes(nextJob.status) &&
            afterPumpActive === 0 &&
            nextJob.repoInfo &&
            (waitingQueue.length === 0 || !worker.healthy);

          if (canCleanupRepo) {
            const targetOwner = nextJob.repoInfo.owner;
            const targetRepo = nextJob.repoInfo.repo;
            withWorkerLock(worker.id, async () => {
              const latestWorker = db.getGithubWorkers().find((w) => w.id === worker.id);
              const stillIdleOnWorker = Number(workerActive.get(worker.id) || 0) === 0;
              const noWaitingNeed = waitingQueue.length === 0 || !latestWorker?.healthy;
              if (stillIdleOnWorker && noWaitingNeed) {
                const delRes = await github.deleteRepo(targetOwner, targetRepo, worker.token).catch(() => ({ deleted: false }));
                if (delRes?.deleted) {
                  console.log(`[GITHUB CLEANUP] Deleted idle repo ${targetOwner}/${targetRepo}`);
                } else if (delRes?.reason === 'missing_delete_repo_scope') {
                  console.warn(`[GITHUB CLEANUP] Token @${targetOwner} lacks delete_repo scope; kept repo.`);
                }
              }
            }).catch(() => {});
          }
        });
      }
    } finally {
      pumping = false;
    }

    if (startedAny && waitingQueue.length > 0) {
      refreshQueuedUsers().catch(() => {});
    }
  }

  async function sendErrorToUserOnly(job, summaryText, logFilePath = null, tailSnippet = '') {
    const failKeyboard = Markup.inlineKeyboard([
      [rgbCallback('🔄 Build Ulang', `ff_mode_${job.mode}`), rgbCallback('🔨 Pilih Mode', 'ff_build_menu')],
      [rgbCallback('⬅️ Menu Utama', 'menu')]
    ]);

    job.percent = 100;
    job.stage = summaryText;

    if (job.cancelled) {
      await updateUserProgress(job, 'BUILD DIBATALKAN', 'Proses build dibatalkan.', failKeyboard);
      return;
    }

    let tempLogCreated = null;
    try {
      let fileToSend = logFilePath;
      if (!fileToSend || !fs.existsSync(fileToSend)) {
        const errDir = path.join(os.tmpdir(), 'ff-err-logs');
        fs.mkdirSync(errDir, { recursive: true });
        fileToSend = path.join(errDir, `flutterforge-error-${job.id}.txt`);
        tempLogCreated = fileToSend;
        const body = [
          `=== FlutterForge Build #${job.id} ===`,
          `App: ${job.appName || '-'}`,
          `Mode: ${job.mode}`,
          `User: ${job.username} (${job.userId})`,
          `Worker: ${job.workerLabel || '-'}`,
          `Time: ${new Date().toISOString()}`,
          '',
          '=== Error Detail ===',
          summaryText,
          tailSnippet ? `\n${tailSnippet}` : ''
        ].join('\n');
        fs.writeFileSync(fileToSend, body, 'utf8');
      }

      const captionBody = buildSafeErrorCaption(job, summaryText, tailSnippet);

      await sendDocumentWithRetry(
        telegram,
        job.userChatId,
        { source: fileToSend, filename: `flutterforge-error-${job.id}.txt` },
        { caption: captionBody, parse_mode: 'HTML', ...failKeyboard }
      );
      if (job.userMsgId) {
        await rich.del(job.userChatId, job.userMsgId);
        job.userMsgId = null;
      }
    } catch (sendErr) {
      console.error('[USER ERROR DELIVERY]', sendErr?.message || sendErr);
      if (job.userMsgId) {
        await updateUserProgress(job, 'BUILD GAGAL ❌', summaryText, failKeyboard);
      } else {
        await rich.send(job.userChatId, {
          richHtml: `<h2>❌ BUILD ERROR · #${rich.esc(job.id)}</h2><blockquote>${rich.esc(summaryText)}</blockquote>`,
          keyboard: failKeyboard
        }).catch(() => {});
      }
    } finally {
      job.finishedDelivery = true;
      if (tempLogCreated) safeRm(tempLogCreated);
    }
  }

  async function processJob(job, worker) {
    job.startedAt = Date.now();
    let repoInfo = null;
    let sourceBranch = null;
    let tempSourceRelease = null;
    let runId = null;
    let jobId = null;
    let lastNotifiedPercent = 0;
    let lastUserEditAt = 0;
    let lastChannelEditAt = Date.now();

    try {
      // 10% - Ensure worker repo & workflow (serialized per worker to prevent create/delete race)
      job.phase = 'staging';
      job.percent = 10;
      job.stage = 'Menyiapkan workspace build...';
      await updateUserProgress(job, 'MEMPROSES BUILD FLUTTER');
      await updateChannelProgress(job);
      lastChannelEditAt = Date.now();

      repoInfo = await withWorkerLock(worker.id, () =>
        github.ensureBuildRepo({ token: worker.token, repoName: worker.repo })
      );
      job.repoInfo = repoInfo;
      if (repoInfo.owner && repoInfo.owner !== worker.login) {
        db.updateWorkerMeta(worker.id, { login: repoInfo.owner, healthy: true });
        job.workerLabel = `Worker #${worker.index} (@${repoInfo.owner})`;
      }

      if (job.cancelled) throw new Error('Build dibatalkan oleh pengguna.');

      // 20% - Stage source project (remote URL/repo, ZIP asset for multi-file/large projects, or direct git push for tiny <=8 file apps)
      job.phase = 'uploading';
      job.percent = 20;
      let dispatchSourceUrl = '';
      let dispatchSourceKind = '';
      let dispatchSourceRemoteBranch = '';

      if (job.sourceType === 'remote' && job.remoteSource) {
        job.stage = `Mengambil proyek (${job.remoteSource.kind})...`;
        await updateUserProgress(job, 'MEMPROSES BUILD FLUTTER');
        dispatchSourceUrl = job.remoteSource.url;
        dispatchSourceKind = job.remoteSource.kind;
        dispatchSourceRemoteBranch = job.remoteSource.branch || '';
      } else {
        const localFiles = github.collectLocalFiles(job.projectDir);
        const projSize = normalizer.getDirectorySizeBytes(job.projectDir);
        if (localFiles.length > 8 || projSize > 2 * 1024 * 1024) {
          job.stage = `Mengunggah proyek (${formatBytes(projSize)})...`;
          await updateUserProgress(job, 'MEMPROSES BUILD FLUTTER');
          const stagedZip = path.join(job.workDir, `staged-${job.id}.zip`);
          normalizer.zipDirectoryToFile(job.projectDir, stagedZip);
          tempSourceRelease = await github.uploadTempSourceZip(repoInfo.owner, repoInfo.repo, job.id, stagedZip, worker.token);
          safeRm(stagedZip);
          dispatchSourceUrl = tempSourceRelease.assetApiUrl;
          dispatchSourceKind = 'gh_asset';
        } else {
          job.stage = `Mengunggah proyek ${job.appName}...`;
          await updateUserProgress(job, 'MEMPROSES BUILD FLUTTER');
          sourceBranch = `builds/${job.id.toLowerCase()}`;
          await github.pushDirectoryToBranch(
            repoInfo.owner,
            repoInfo.repo,
            repoInfo.defaultBranch,
            sourceBranch,
            job.projectDir,
            job.id,
            worker.token
          );
        }
      }

      if (job.cancelled) throw new Error('Build dibatalkan oleh pengguna.');

      // 30% - Dispatch build workflow
      job.phase = 'building';
      job.percent = 30;
      job.stage = 'Memulai cloud build Flutter...';
      await updateUserProgress(job, 'BUILD BERJALAN');
      await updateChannelProgress(job);
      lastNotifiedPercent = 30;
      lastUserEditAt = Date.now();
      lastChannelEditAt = Date.now();

      await github.dispatchBuildWorkflow({
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        defaultBranch: repoInfo.defaultBranch,
        buildId: job.id,
        buildMode: job.mode,
        sourceBranch: sourceBranch || '',
        sourceUrl: dispatchSourceUrl,
        sourceKind: dispatchSourceKind,
        sourceRemoteBranch: dispatchSourceRemoteBranch,
        flutterChannel: job.flutterChannel,
        buildFlags: job.buildFlags,
        token: worker.token
      });

      const run = await github.findWorkflowRun(repoInfo.owner, repoInfo.repo, job.id, 22, worker.token);
      if (!run) {
        throw new Error(
          job.ownerFlag
            ? 'Build job tidak merespons setelah dispatch. Pastikan token worker valid (scope repo + workflow).'
            : 'Server build sedang tidak merespons. Silakan coba lagi.'
        );
      }
      runId = run.id;
      job.runId = runId;

      // Adaptive resilient poll loop (scales smoothly under high concurrency)
      const deadline = Date.now() + Number(config.build?.timeoutMs || 30 * 60 * 1000);
      let finalRun = run;
      let finalJob = null;
      let consecutiveErrors = 0;

      while (Date.now() < deadline) {
        const activeOnWorker = Number(workerActive.get(worker.id) || 1);
        const basePoll = Number(config.build?.pollIntervalMs || 5000);
        const adaptivePoll = Math.min(20000, Math.max(basePoll, 3500 + activeOnWorker * 1500)) + Math.floor(Math.random() * 1200);
        await new Promise((r) => setTimeout(r, adaptivePoll));

        if (job.cancelled) {
          await github.cancelWorkflowRun(repoInfo.owner, repoInfo.repo, runId, worker.token);
          throw new Error('Build dibatalkan.');
        }

        let snap;
        try {
          snap = await github.getRunAndJobs(repoInfo.owner, repoInfo.repo, runId, worker.token);
          consecutiveErrors = 0;
        } catch (pollErr) {
          consecutiveErrors += 1;
          console.warn(`[BUILD POLL WARN #${job.id}] (${consecutiveErrors}/18): ${pollErr?.message || pollErr}`);
          if (consecutiveErrors >= 18) {
            throw new Error(`Koneksi server build terputus berulang kali: ${pollErr?.message || pollErr}`);
          }
          continue;
        }

        finalRun = snap.run;
        finalJob = snap.job;
        if (finalJob?.id) jobId = finalJob.id;

        const prog = github.computeProgressFromJob(finalRun, finalJob);
        if (prog.failedStep) job.failedStep = prog.failedStep;
        const changed = prog.percent !== job.percent || prog.stage !== job.stage;
        job.percent = Math.max(job.percent, prog.percent);
        job.stage = prog.stage;

        if (changed && (Date.now() - lastUserEditAt >= 6000 || finalRun.status === 'completed')) {
          lastUserEditAt = Date.now();
          await updateUserProgress(job, 'BUILD BERJALAN');
          const shouldEditChannel = (job.percent - lastNotifiedPercent >= 20) ||
            (Date.now() - lastChannelEditAt >= 15000 && job.percent !== lastNotifiedPercent);
          if (shouldEditChannel && finalRun.status !== 'completed') {
            lastNotifiedPercent = job.percent;
            lastChannelEditAt = Date.now();
            await updateChannelProgress(job);
          }
        }

        if (finalRun.status === 'completed') break;
      }

      if (finalRun.status !== 'completed') {
        throw new Error('Waktu tunggu build habis (timeout 30 menit).');
      }

      const outDir = path.join(job.workDir, 'artifacts');

      // SUCCESS FLOW
      if (finalRun.conclusion === 'success') {
        job.phase = 'uploading';
        job.percent = 95;
        job.stage = 'Mengunduh file hasil build...';
        await updateUserProgress(job, 'MENYIAPKAN FILE HASIL');

        const binaries = await github.downloadArtifactOutputs(repoInfo.owner, repoInfo.repo, runId, job.id, outDir, worker.token, job.mode);
        if (!binaries.length) {
          throw new Error('Build selesai namun file output tidak ditemukan.');
        }

        const deliveries = job.mode === 'split-apk' ? binaries : [binaries[0]];

        job.percent = 100;
        job.stage = 'Build selesai!';
        job.status = 'success';
        db.recordBuildResult(job.userId, true);

        const duration = formatDurationMs(Date.now() - job.startedAt);
        const finishedWib = formatWibTime();
        const retryKb = Markup.inlineKeyboard([
          [rgbCallback('🔨 Build Lagi', 'ff_build_menu'), rgbCallback('⬅️ Menu Utama', 'menu')]
        ]);

        const maxBytes = Number(config.build?.maxTelegramFileMb || 49.5) * 1024 * 1024;
        const deliveryNotes = [];
        let sentViaTelegramDoc = false;

        for (const bin of deliveries) {
          const baseCaption = `🎉 <b>BUILD BERHASIL · #${rich.esc(job.id)}</b>\n\n` +
            `<blockquote><b>👤 User:</b> ${rich.esc(job.username)} (${rich.esc(job.roleLabel)})\n` +
            `<b>📦 Proyek:</b> ${rich.esc(job.appName)}\n` +
            `<b>⚙️ Mode:</b> ${rich.esc(MODE_LABELS[job.mode] || job.mode)}\n` +
            `<b>💾 File:</b> ${rich.esc(bin.name)} (${formatBytes(bin.size)})\n` +
            `<b>⏱️ Durasi:</b> ${duration}\n` +
            `<b>🖥 Server:</b> ${rich.esc(job.workerLabel || 'Cloud Worker')}\n` +
            `<b>🕒 Selesai:</b> ${rich.esc(finishedWib)}</blockquote>\n` +
            `✓ Output tervalidasi • Siap digunakan`;

          let directSent = false;
          if (bin.size <= maxBytes) {
            try {
              await updateUserProgress(job, 'BUILD SUKSES ✅', `Selesai dalam ${duration}. Mengirim ${bin.name}...`, retryKb);
              await sendDocumentWithRetry(
                telegram,
                job.userChatId,
                { source: bin.file, filename: bin.name },
                {
                  caption: baseCaption,
                  parse_mode: 'HTML',
                  ...retryKb
                }
              );
              directSent = true;
              sentViaTelegramDoc = true;
              deliveryNotes.push(`${bin.name} (${formatBytes(bin.size)}) -> Telegram`);
            } catch (sendErr) {
              const errMsg = String(sendErr?.message || sendErr || '');
              if (!/413|too big|entity too large/i.test(errMsg)) {
                throw sendErr;
              }
            }
          }

          if (!directSent) {
            const partsDir = path.join(outDir, 'tg-parts');
            const parts = splitFileToParts(bin.file, partsDir, bin.name, 45 * 1024 * 1024);
            await updateUserProgress(
              job,
              'BUILD SUKSES ✅',
              `Selesai dalam ${duration}. Mengirim ${bin.name} (${formatBytes(bin.size)}) dalam ${parts.length} bagian ke Telegram...`
            );
            for (const part of parts) {
              const isLast = part.index === part.total;
              const partCaption = isLast
                ? `${baseCaption}\n🧩 <b>Bagian:</b> ${part.index}/${part.total} (gabungkan file <code>.001</code>.. dengan ZArchiver untuk instalasi)`
                : `📦 <b>${rich.esc(part.name)}</b> · Bagian ${part.index}/${part.total} (<code>#${job.id}</code>)`;
              await sendDocumentWithRetry(
                telegram,
                job.userChatId,
                { source: part.file, filename: part.name },
                {
                  caption: partCaption,
                  parse_mode: 'HTML',
                  ...(isLast ? retryKb : {})
                }
              );
              safeRm(part.file);
            }
            sentViaTelegramDoc = true;
            deliveryNotes.push(`${bin.name} (${formatBytes(bin.size)}) -> Telegram (${parts.length} bagian)`);
          }
        }

        job.finishedDelivery = true;

        if (sentViaTelegramDoc && job.userMsgId) {
          await rich.del(job.userChatId, job.userMsgId);
          job.userMsgId = null;
        }

        db.saveBuildHistory({
          id: job.id,
          userId: job.userId,
          username: job.username,
          role: job.roleKey,
          mode: job.mode,
          appName: job.appName,
          status: 'success',
          duration,
          outputs: deliveryNotes,
          finishedAt: new Date().toISOString()
        });

        job.channelMsgId = await notifyChannel(
          'success',
          renderBuildCardHtml(job, `BUILD SUKSES ✅ · #${job.id}`, `Output: ${deliveryNotes.join(' | ')}`),
          null,
          job.channelMsgId
        );
        return;
      }

      // FAILURE FLOW -> Sent ONLY to user who triggered the build, NEVER to channel
      job.status = job.cancelled ? 'cancelled' : 'failed';
      if (!job.cancelled) db.recordBuildResult(job.userId, false);

      const logRes = await github.downloadBuildLogTxt(repoInfo.owner, repoInfo.repo, runId, jobId, job.id, outDir, worker.token);
      const tailLines = String(logRes.text || '')
        .split('\n')
        .filter((l) => l.trim())
        .slice(-16)
        .join('\n')
        .slice(0, 700);

      await sendErrorToUserOnly(
        job,
        job.cancelled ? 'Build dibatalkan.' : 'Build gagal. File log (.txt) telah dikirim langsung ke chat kamu.',
        logRes.file,
        tailLines
      );

      db.saveBuildHistory({
        id: job.id,
        userId: job.userId,
        username: job.username,
        role: job.roleKey,
        mode: job.mode,
        appName: job.appName,
        status: job.status,
        duration: formatDurationMs(Date.now() - job.startedAt),
        finishedAt: new Date().toISOString()
      });
    } catch (error) {
      const msg = String(error?.message || error || 'Terjadi kendala saat build');
      if (error?.status === 401 || (error?.status === 403 && /bad credentials|suspended|resource not accessible|scope/i.test(msg))) {
        db.updateWorkerMeta(worker.id, { healthy: false });
      } else if (error?.status === 403 || error?.status === 429) {
        workerCooldown.set(worker.id, Date.now() + 60 * 1000);
        setTimeout(() => pumpQueue(), 61 * 1000).unref();
      }
      if (runId && !job.cancelled) db.recordBuildResult(job.userId, false);
      job.status = job.cancelled ? 'cancelled' : 'failed';

      await sendErrorToUserOnly(job, msg);

      db.saveBuildHistory({
        id: job.id,
        userId: job.userId,
        username: job.username,
        role: job.roleKey,
        mode: job.mode,
        appName: job.appName,
        status: job.status,
        error: msg,
        finishedAt: new Date().toISOString()
      });
    } finally {
      if (repoInfo && sourceBranch) {
        await github.deleteBranch(repoInfo.owner, repoInfo.repo, sourceBranch, worker.token);
      }
      if (repoInfo && tempSourceRelease) {
        await github.deleteRelease(repoInfo.owner, repoInfo.repo, tempSourceRelease.releaseId, tempSourceRelease.tagName, worker.token);
      }
    }
  }

  return {
    MODE_LABELS,
    enqueueBuild,
    cancelBuild,
    getQueueSnapshot,
    notifyChannel,
    pumpQueue
  };
}

module.exports = {
  MODE_LABELS,
  KNOWN_PLUGIN_VERSIONS: normalizer.KNOWN_PLUGIN_VERSIONS,
  makeProgressBar,
  formatBytes,
  formatDurationMs,
  formatWibTime,
  prepareProjectWorkspace: normalizer.prepareProjectWorkspace,
  buildSafeErrorCaption,
  createBuilder
};
