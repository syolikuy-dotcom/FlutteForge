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
  return `${'▓'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))} ${p}%`;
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
  if (buildOptions.universalAbi) flags.push('--universal');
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

function sanitizeBaseOutputName(rawName, fallback = 'flutterforge_app') {
  const baseOnly = path.basename(String(rawName || '').trim())
    .replace(/\.(?:zip|dart|tar\.gz|tgz|apk|aab)$/i, '');
  const cleaned = baseOnly
    .replace(/[\\/:*?"<>|\r\n\0]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || fallback;
}

function buildMatchedOutputFilename(baseName, originalBinaryName, mode = 'release') {
  const rawExt = path.extname(String(originalBinaryName || '')).toLowerCase();
  const fallbackExt = mode === 'aab' ? '.aab' : mode === 'web' ? '.zip' : '.apk';
  const ext = ['.apk', '.aab', '.zip'].includes(rawExt) ? rawExt : fallbackExt;
  const fallbackBase = path.basename(String(originalBinaryName || ''), rawExt) || 'flutterforge_app';
  const safeBase = sanitizeBaseOutputName(baseName, fallbackBase);
  return `${safeBase}${ext}`;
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
function createBuilder({ telegram, rgbCallback, isOwner, disableRecovery = false }) {
  const waitingQueue = [];
  const runningJobs = new Map();
  const workerActive = new Map();
  const workerCooldown = new Map();
  const workerLocks = new Map();
  const recoveryStartedIds = new Set();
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

  function persistJobState(job) {
    if (!job || !job.id) return;
    if (['success', 'failed', 'cancelled'].includes(job.status)) return;
    try {
      db.saveActiveJob({
        id: job.id,
        userId: job.userId,
        username: job.username,
        roleKey: job.roleKey,
        roleLabel: job.roleLabel,
        ownerFlag: Boolean(job.ownerFlag),
        userChatId: job.userChatId,
        userMsgId: job.userMsgId || null,
        channelMsgId: job.channelMsgId || null,
        workerId: job.workerId || null,
        workerLabel: job.workerLabel || '',
        repoOwner: job.repoInfo?.owner || job.repoOwner || '',
        repoName: job.repoInfo?.repo || job.repoName || '',
        sourceBranch: job.sourceBranch || '',
        tempReleaseId: job.tempSourceRelease?.releaseId || job.tempReleaseId || null,
        tempReleaseTag: job.tempSourceRelease?.tagName || job.tempReleaseTag || '',
        runId: job.runId || null,
        mode: job.mode,
        flutterChannel: job.flutterChannel || '',
        buildFlags: job.buildFlags || '',
        sourceType: job.sourceType,
        remoteSource: job.remoteSource || null,
        webToApkUrl: job.webToApkUrl || null,
        webToApkTitle: job.webToApkTitle || '',
        stagingZipPath: job.stagingZipPath || '',
        sourceBaseName: job.sourceBaseName || '',
        appName: job.appName,
        version: job.version,
        percent: job.percent,
        stage: job.stage,
        queuedAt: job.queuedAt,
        startedAt: job.startedAt,
        status: job.status
      });
    } catch (_) {}
  }

  function scheduleIdleRepoCleanup(worker, finishedJob) {
    const afterPumpActive = Number(workerActive.get(worker.id) || 0);
    const canCleanupRepo = finishedJob.finishedDelivery === true &&
      ['success', 'failed', 'cancelled'].includes(finishedJob.status) &&
      afterPumpActive === 0 &&
      finishedJob.repoInfo &&
      (waitingQueue.length === 0 || !worker.healthy);

    if (!canCleanupRepo) return;

    const targetOwner = finishedJob.repoInfo.owner;
    const targetRepo = finishedJob.repoInfo.repo;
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
    const pct = Math.max(0, Math.min(100, Math.round(job.percent || 0)));
    const bar = makeProgressBar(pct);
    const serverText = job.workerLabel ? job.workerLabel : '⏳ PROCESSING';
    const rows = [
      ['🔥 Server', serverText],
      ['💻 Projek', `${job.appName || '-'} (#${job.id})`],
      ['⚙️ Mode', MODE_LABELS[job.mode] || job.mode],
      ['📊 Progress', `📦 ${pct}%`]
    ];
    if (job.startedAt) {
      rows.push(['⏱ Durasi', formatDurationMs(Date.now() - job.startedAt)]);
    }

    return `<h2>${rich.esc(statusTitle)}</h2><hr/>` +
      rich.table(['Komponen', 'Status'], rows) +
      `<p><code>${rich.esc(bar)}</code><br/><i>${rich.esc(extraNotes || job.stage || 'Building...')}</i></p>`;
  }

  async function replaceUserStatus(job, opts = {}) {
    if (!job.userChatId) return false;
    try {
      const sent = await rich.replace(job.userChatId, job.userMsgId, opts);
      if (sent?.message_id) job.userMsgId = sent.message_id;
      return true;
    } catch (_) {
      return false;
    }
  }

  async function updateUserProgress(job, title, extraNotes = '', keyboard = null) {
    if (!job.userChatId || !job.userMsgId) return false;
    const cancelKb = keyboard || Markup.inlineKeyboard([
      [rgbCallback('❌ Batalkan', `ff_cbuild_${job.id}`)]
    ]);
    const html = renderBuildCardHtml(job, title, extraNotes);
    return rich.edit(job.userChatId, job.userMsgId, { richHtml: html, keyboard: cancelKb }).catch(() => false);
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
            [rgbCallback('🏠 Menu Utama', 'menu')]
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
      db.removeActiveJob(job.id);
      db.saveBuildHistory({
        id: job.id,
        status: 'cancelled',
        finishedAt: new Date().toISOString()
      });
      await updateUserProgress(
        job,
        'BUILD DIBATALKAN',
        'Antrian build dibatalkan.',
        Markup.inlineKeyboard([[rgbCallback('🔨 Build Baru', 'ff_build_menu'), rgbCallback('🏠 Menu Utama', 'menu')]])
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
    remoteSource = null,
    webToApkUrl = null,
    webToApkTitle = ''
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
    if (webToApkUrl) {
      sourceType = 'web2apk';
      prepared = normalizer.generateWebToApkWorkspace({ url: webToApkUrl, appName: webToApkTitle });
    } else if (remoteSource && remoteSource.url) {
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

    // Stage local uploaded projects on disk so restarts never lose the source project
    let stagingZipPath = '';
    if (sourceType === 'file') {
      try {
        stagingZipPath = db.saveStagingZipPath(buildId);
        normalizer.zipDirectoryToFile(prepared.projectDir, stagingZipPath);
      } catch (_) {
        stagingZipPath = '';
      }
    }

    const sourceBaseName = fileName
      ? sanitizeBaseOutputName(fileName, prepared.appName)
      : webToApkTitle
        ? sanitizeBaseOutputName(webToApkTitle, prepared.appName)
        : webToApkUrl
          ? sanitizeBaseOutputName(prepared.title || prepared.appName, prepared.appName)
          : remoteSource?.appName
            ? sanitizeBaseOutputName(remoteSource.appName, prepared.appName)
            : sanitizeBaseOutputName(prepared.appName, 'flutterforge_app');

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
      sourceBranch: '',
      tempSourceRelease: null,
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
      webToApkUrl: webToApkUrl || null,
      webToApkTitle: webToApkTitle || '',
      stagingZipPath,
      sourceBaseName,
      appName: fileName ? sourceBaseName : prepared.appName,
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
      [rgbCallback('📊 Antrian', 'ff_queue'), rgbCallback('❌ Batalkan', `ff_cbuild_${job.id}`)]
    ]);

    const initialTg = isBusy
      ? `⏳ <b>Menunggu antrian worker build (#${position})...</b>\n<blockquote>Proyek: <b>${rich.esc(job.appName)}</b> · Slot penuh (${runningJobs.size}/${totalCap} aktif)</blockquote>`
      : `⏳ <b>Mencari worker build...</b>`;

    const sent = await rich.replace(chatId, existingMsgId, {
      tg: initialTg,
      forceTelegramHtml: true,
      keyboard: isBusy ? queueKeyboard : undefined,
      replyTo: existingMsgId ? undefined : replyToMessageId
    });
    job.userMsgId = sent?.message_id || null;

    job.channelMsgId = await notifyChannel('queued', renderBuildCardHtml(job, `BUILD MASUK ANTRIAN #${position}`));
    persistJobState(job);

    pumpQueue();
    return { job, position };
  }

  function pumpQueue() {
    if (!disableRecovery && recoveryStartedIds.size === 0) {
      recoverInterruptedBuilds().catch(() => {});
    }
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
        persistJobState(nextJob);
        startedAny = true;

        processJob(nextJob, worker).finally(() => {
          const cur = Number(workerActive.get(worker.id) || 1);
          const nextActive = Math.max(0, cur - 1);
          workerActive.set(worker.id, nextActive);
          runningJobs.delete(nextJob.id);
          db.removeActiveJob(nextJob.id);
          safeRm(nextJob.workDir);
          pumpQueue();
          scheduleIdleRepoCleanup(worker, nextJob);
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
      [rgbCallback('🏠 Menu Utama', 'menu')]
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

  async function pollAndDeliverRun(job, worker, repoInfo, runId, initialRun = null) {
    let jobId = null;
    let lastNotifiedPercent = job.percent || 30;
    let lastUserEditAt = Date.now();
    let lastChannelEditAt = Date.now();

    const deadline = Date.now() + Number(config.build?.timeoutMs || 30 * 60 * 1000);
    let finalRun = initialRun || { id: runId, status: 'in_progress' };
    let finalJob = null;
    let consecutiveErrors = 0;

    while (Date.now() < deadline) {
      if (finalRun.status === 'completed') break;

      const activeOnWorker = Number(workerActive.get(worker.id) || 1);
      const basePoll = Number(config.build?.pollIntervalMs || 3000);
      const adaptivePoll = Math.min(18000, Math.max(basePoll, 2500 + activeOnWorker * 1200)) + Math.floor(Math.random() * 800);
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
      job.percent = Math.max(job.percent || 0, prog.percent);
      job.stage = prog.stage;

      if (changed && (Date.now() - lastUserEditAt >= 6000 || finalRun.status === 'completed')) {
        lastUserEditAt = Date.now();
        await updateUserProgress(job, '🚀 Build Flutter Berjalan');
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
      job.stage = 'Mengunduh & memverifikasi hasil build...';
      await updateUserProgress(job, '🚀 Build Flutter Berjalan');

      const binaries = await github.downloadArtifactOutputs(repoInfo.owner, repoInfo.repo, runId, job.id, outDir, worker.token, job.mode);
      if (!binaries.length) {
        throw new Error('Build selesai namun file output tidak ditemukan.');
      }

      const rawBin = binaries[0];
      const matchedName = buildMatchedOutputFilename(job.sourceBaseName || job.appName, rawBin.name, job.mode);
      const renamedPath = path.join(path.dirname(rawBin.file), matchedName);
      let finalFile = rawBin.file;
      if (path.resolve(renamedPath) !== path.resolve(rawBin.file)) {
        try {
          fs.renameSync(rawBin.file, renamedPath);
          finalFile = renamedPath;
        } catch (_) {}
      }
      const primaryBin = { ...rawBin, file: finalFile, name: matchedName };
      const deliveries = [primaryBin];

      job.percent = 100;
      job.stage = 'Build selesai!';
      job.status = 'success';
      db.recordBuildResult(job.userId, true);

      const duration = formatDurationMs(Date.now() - (job.startedAt || Date.now()));
      const finishedWib = formatWibTime();
      const retryKb = Markup.inlineKeyboard([
        [rgbCallback('🔨 Build Lagi', 'ff_build_menu'), rgbCallback('🏠 Menu Utama', 'menu')]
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
      duration: formatDurationMs(Date.now() - (job.startedAt || Date.now())),
      finishedAt: new Date().toISOString()
    });
  }

  async function processJob(job, worker) {
    job.startedAt = job.startedAt || Date.now();
    let repoInfo = null;
    let sourceBranch = null;
    let tempSourceRelease = null;
    let runId = null;

    try {
      // 10% - Ensure worker repo & workflow (delete-then-send anti-spam transition)
      job.phase = 'staging';
      job.percent = 10;
      job.stage = 'Menyiapkan worker & repository build...';
      await replaceUserStatus(job, {
        tg: `⏳ <b>Worker ditemukan (${rich.esc(job.workerLabel || 'Cloud Worker')})</b>`,
        forceTelegramHtml: true
      });
      await updateChannelProgress(job);

      repoInfo = await withWorkerLock(worker.id, () =>
        github.ensureBuildRepo({ token: worker.token, repoName: worker.repo })
      );
      job.repoInfo = repoInfo;
      if (repoInfo.owner && repoInfo.owner !== worker.login) {
        db.updateWorkerMeta(worker.id, { login: repoInfo.owner, healthy: true });
        job.workerLabel = `Worker #${worker.index} (@${repoInfo.owner})`;
      }
      persistJobState(job);

      if (job.cancelled) throw new Error('Build dibatalkan oleh pengguna.');

      // 20% - Stage source project (delete previous pill, send upload pill)
      job.phase = 'uploading';
      job.percent = 20;
      let dispatchSourceUrl = '';
      let dispatchSourceKind = '';
      let dispatchSourceRemoteBranch = '';

      if (job.sourceType === 'remote' && job.remoteSource) {
        job.stage = `Mengambil proyek (${job.remoteSource.kind})...`;
        await replaceUserStatus(job, {
          tg: `⏳ <b>Mengambil proyek (${rich.esc(job.remoteSource.appName || job.remoteSource.kind)})...</b>`,
          forceTelegramHtml: true
        });
        dispatchSourceUrl = job.remoteSource.url;
        dispatchSourceKind = job.remoteSource.kind;
        dispatchSourceRemoteBranch = job.remoteSource.branch || '';
      } else {
        const localFiles = github.collectLocalFiles(job.projectDir);
        const projSize = normalizer.getDirectorySizeBytes(job.projectDir);
        await replaceUserStatus(job, {
          tg: `⏳ <b>File disiapkan &amp; diunggah (${formatBytes(projSize)})...</b>`,
          forceTelegramHtml: true
        });
        if (localFiles.length > 8 || projSize > 2 * 1024 * 1024) {
          job.stage = `Mengunggah proyek (${formatBytes(projSize)})...`;
          const stagedZip = path.join(job.workDir, `staged-${job.id}.zip`);
          normalizer.zipDirectoryToFile(job.projectDir, stagedZip);
          tempSourceRelease = await github.uploadTempSourceZip(repoInfo.owner, repoInfo.repo, job.id, stagedZip, worker.token);
          job.tempSourceRelease = tempSourceRelease;
          safeRm(stagedZip);
          dispatchSourceUrl = tempSourceRelease.assetApiUrl;
          dispatchSourceKind = 'gh_asset';
        } else {
          job.stage = `Mengunggah proyek ${job.appName}...`;
          sourceBranch = `builds/${job.id.toLowerCase()}`;
          job.sourceBranch = sourceBranch;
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

      // 30% - Delete pill & send full Rich Build Progress Card
      job.phase = 'building';
      job.percent = 30;
      job.stage = 'Memulai cloud build Flutter...';
      await replaceUserStatus(job, {
        richHtml: renderBuildCardHtml(job, '🚀 Build Flutter Berjalan'),
        keyboard: Markup.inlineKeyboard([[rgbCallback('❌ Batalkan Build', `ff_cbuild_${job.id}`)]])
      });
      await updateChannelProgress(job);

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

      const run = await github.findWorkflowRun(repoInfo.owner, repoInfo.repo, job.id, 24, worker.token);
      if (!run) {
        throw new Error(
          job.ownerFlag
            ? 'Build job tidak merespons setelah dispatch. Pastikan token worker valid (scope repo + workflow).'
            : 'Server build sedang tidak merespons. Silakan coba lagi.'
        );
      }
      runId = run.id;
      job.runId = runId;
      persistJobState(job);
      db.removeStagingFile(job.id);

      await pollAndDeliverRun(job, worker, repoInfo, runId, run);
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

  async function resumeRunningJob(saved, worker, existingRun = null) {
    const workDir = path.join(os.tmpdir(), `ff-resume-${saved.id}-${crypto.randomBytes(2).toString('hex')}`);
    fs.mkdirSync(workDir, { recursive: true });
    const repoInfo = {
      owner: saved.repoOwner || worker.login || '',
      repo: saved.repoName || worker.repo || 'WORK-1',
      defaultBranch: 'main'
    };
    const job = {
      id: saved.id,
      userId: String(saved.userId),
      username: saved.username || String(saved.userId),
      roleKey: saved.roleKey || 'user',
      roleLabel: saved.roleLabel || '✨ User',
      ownerFlag: Boolean(saved.ownerFlag),
      userChatId: saved.userChatId,
      userMsgId: saved.userMsgId || null,
      channelMsgId: saved.channelMsgId || null,
      workerId: worker.id,
      workerLabel: worker.login ? `Worker #${worker.index} (@${worker.login})` : `Worker #${worker.index}`,
      workerToken: worker.token,
      repoInfo,
      sourceBranch: saved.sourceBranch || '',
      tempSourceRelease: saved.tempReleaseId ? { releaseId: saved.tempReleaseId, tagName: saved.tempReleaseTag || '' } : null,
      runId: saved.runId,
      cancelled: false,
      finishedDelivery: false,
      failedStep: '',
      phase: 'building',
      mode: saved.mode || 'release',
      flutterChannel: saved.flutterChannel || '',
      buildFlags: saved.buildFlags || '',
      sourceType: saved.sourceType || 'file',
      remoteSource: saved.remoteSource || null,
      sourceBaseName: saved.sourceBaseName || saved.appName || 'flutter_app',
      appName: saved.appName || 'flutter_app',
      version: saved.version || '1.0.0+1',
      workDir,
      projectDir: workDir,
      percent: Math.max(30, Number(saved.percent || 30)),
      stage: 'Melanjutkan pemantauan build setelah restart...',
      queuedAt: Number(saved.queuedAt || Date.now()),
      startedAt: Number(saved.startedAt || saved.queuedAt || Date.now()),
      status: 'running'
    };

    workerActive.set(worker.id, Number(workerActive.get(worker.id) || 0) + 1);
    runningJobs.set(job.id, job);

    try {
      await updateUserProgress(job, '🚀 Build Flutter Berjalan', 'Server restart selesai — melanjutkan build tanpa mengulang.');
      await pollAndDeliverRun(job, worker, repoInfo, saved.runId, existingRun);
    } catch (error) {
      const msg = String(error?.message || error || 'Gagal melanjutkan build setelah restart');
      job.status = job.cancelled ? 'cancelled' : 'failed';
      if (!job.cancelled) db.recordBuildResult(job.userId, false);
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
      if (repoInfo.owner && job.sourceBranch) {
        await github.deleteBranch(repoInfo.owner, repoInfo.repo, job.sourceBranch, worker.token);
      }
      if (repoInfo.owner && job.tempSourceRelease) {
        await github.deleteRelease(repoInfo.owner, repoInfo.repo, job.tempSourceRelease.releaseId, job.tempSourceRelease.tagName, worker.token);
      }
      const cur = Number(workerActive.get(worker.id) || 1);
      workerActive.set(worker.id, Math.max(0, cur - 1));
      runningJobs.delete(job.id);
      db.removeActiveJob(job.id);
      safeRm(workDir);
      pumpQueue();
      scheduleIdleRepoCleanup(worker, job);
    }
  }

  async function recoverInterruptedBuilds() {
    const savedJobs = db.getActiveJobs();
    if (!savedJobs.length) return { recovered: 0 };

    const workers = db.getGithubWorkers().filter((w) => w.healthy);
    if (!workers.length) return { recovered: 0, waitingForWorkers: savedJobs.length };

    let recovered = 0;
    for (const saved of savedJobs) {
      if (!saved?.id || recoveryStartedIds.has(saved.id)) continue;
      if (runningJobs.has(saved.id) || waitingQueue.some((j) => j.id === saved.id)) continue;

      const matchedWorker = workers.find((w) => w.id === saved.workerId)
        || workers.find((w) => saved.repoOwner && w.login && w.login.toLowerCase() === saved.repoOwner.toLowerCase())
        || workers[0];

      // Case 1: Run ID is already known -> re-attach directly to GitHub Actions run without restarting!
      if (saved.runId && matchedWorker) {
        recoveryStartedIds.add(saved.id);
        recovered += 1;
        resumeRunningJob(saved, matchedWorker).catch(() => {});
        continue;
      }

      // Case 2: Dispatched or mid-dispatch without stored runId -> probe GitHub Actions before re-queueing
      if (saved.repoOwner && saved.repoName && matchedWorker) {
        const liveRun = await github.findWorkflowRun(saved.repoOwner, saved.repoName, saved.id, 1, matchedWorker.token).catch(() => null);
        if (liveRun?.id) {
          saved.runId = liveRun.id;
          recoveryStartedIds.add(saved.id);
          recovered += 1;
          resumeRunningJob(saved, matchedWorker, liveRun).catch(() => {});
          continue;
        }
      }

      // Case 3: Queued / pre-dispatch -> re-hydrate workspace from saved Web2APK, Remote URL, or staging ZIP
      try {
        let prepared = null;
        if (saved.sourceType === 'web2apk' && saved.webToApkUrl) {
          prepared = normalizer.generateWebToApkWorkspace({ url: saved.webToApkUrl, appName: saved.webToApkTitle || '' });
        } else if (saved.sourceType === 'remote' && saved.remoteSource?.url) {
          const workDir = path.join(os.tmpdir(), `ff-work-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
          fs.mkdirSync(workDir, { recursive: true });
          prepared = {
            appName: saved.remoteSource.appName || saved.appName || 'flutter_remote_app',
            version: saved.version || '1.0.0+1',
            workDir,
            projectDir: workDir
          };
        } else if (saved.stagingZipPath && fs.existsSync(saved.stagingZipPath)) {
          prepared = normalizer.prepareProjectWorkspace({
            filePath: saved.stagingZipPath,
            fileName: `${saved.appName || 'project'}.zip`
          });
        }

        if (!prepared) {
          db.removeActiveJob(saved.id);
          continue;
        }

        recoveryStartedIds.add(saved.id);
        recovered += 1;
        waitingQueue.push({
          ...saved,
          status: 'queued',
          phase: 'queued',
          cancelled: false,
          finishedDelivery: false,
          failedStep: '',
          repoInfo: null,
          workerId: null,
          workerLabel: '',
          workerToken: '',
          workDir: prepared.workDir,
          projectDir: prepared.projectDir,
          stage: 'Melanjutkan antrian setelah restart server...'
        });
      } catch (_) {
        db.removeActiveJob(saved.id);
      }
    }

    if (waitingQueue.length > 0) {
      waitingQueue.sort((a, b) => (Number(b.ownerFlag) - Number(a.ownerFlag)) || (a.queuedAt - b.queuedAt));
      pumpQueue();
    }

    return { recovered };
  }

  return {
    MODE_LABELS,
    enqueueBuild,
    cancelBuild,
    getQueueSnapshot,
    notifyChannel,
    pumpQueue,
    recoverInterruptedBuilds
  };
}

module.exports = {
  MODE_LABELS,
  KNOWN_PLUGIN_VERSIONS: normalizer.KNOWN_PLUGIN_VERSIONS,
  makeProgressBar,
  formatBytes,
  formatDurationMs,
  formatWibTime,
  sanitizeBaseOutputName,
  buildMatchedOutputFilename,
  prepareProjectWorkspace: normalizer.prepareProjectWorkspace,
  buildSafeErrorCaption,
  createBuilder
};
