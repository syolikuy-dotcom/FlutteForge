'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const config = require('../config');

const KNOWN_PLUGIN_VERSIONS = {
  cupertino_icons: '^1.0.8',
  http: '^1.2.2',
  dio: '^5.7.0',
  provider: '^6.1.2',
  get: '^4.6.6',
  bloc: '^8.1.4',
  flutter_bloc: '^8.1.6',
  equatable: '^2.0.7',
  riverpod: '^2.6.1',
  flutter_riverpod: '^2.6.1',
  go_router: '^14.6.0',
  shared_preferences: '^2.3.3',
  flutter_secure_storage: '^9.2.2',
  path_provider: '^2.1.5',
  path: '^1.9.0',
  url_launcher: '^6.3.1',
  cached_network_image: '^3.4.1',
  flutter_svg: '^2.0.10+1',
  google_fonts: '^6.2.1',
  intl: '^0.19.0',
  sqflite: '^2.4.1',
  hive: '^2.2.3',
  hive_flutter: '^1.1.0',
  lottie: '^3.1.3',
  webview_flutter: '^4.10.0',
  permission_handler: '^11.3.1',
  image_picker: '^1.1.2',
  file_picker: '^8.1.4',
  geolocator: '^13.0.2',
  geocoding: '^3.0.0',
  google_maps_flutter: '^2.10.0',
  lucide_icons: '^0.257.0',
  font_awesome_flutter: '^10.8.0',
  fl_chart: '^0.69.2',
  animate_do: '^3.3.4',
  flutter_animate: '^4.5.2',
  shimmer: '^3.0.0',
  just_audio: '^0.9.46',
  audio_service: '^0.18.15',
  audio_session: '^0.1.21',
  video_player: '^2.9.2',
  chewie: '^1.8.5',
  share_plus: '^10.1.2',
  connectivity_plus: '^6.1.0',
  device_info_plus: '^11.1.1',
  package_info_plus: '^8.1.1',
  flutter_local_notifications: '^18.0.1',
  local_auth: '^2.3.0',
  mobile_scanner: '^6.0.2',
  qr_flutter: '^4.1.0',
  flutter_screenutil: '^5.9.3',
  fluttertoast: '^8.2.8',
  wakelock_plus: '^1.2.8',
  app_links: '^6.3.3',
  supabase_flutter: '^2.8.1',
  firebase_core: '^3.8.1',
  firebase_auth: '^5.3.4',
  cloud_firestore: '^5.5.1',
  firebase_storage: '^12.3.7',
  firebase_messaging: '^15.1.6',
  rxdart: '^0.28.0',
  crypto: '^3.0.6',
  uuid: '^4.5.1',
  palette_generator: '^0.3.3+4'
};

const SKIP_EXTRACT_SEGMENTS = new Set([
  '.git',
  '.dart_tool',
  'build',
  'node_modules',
  '.idea',
  '.gradle',
  '__MACOSX'
]);

const ASSET_DIR_NAMES = new Set([
  'assets',
  'asset',
  'images',
  'image',
  'img',
  'fonts',
  'font',
  'audio',
  'sounds',
  'lottie',
  'animations',
  'icons',
  'svg',
  'json',
  'data'
]);

function walkFiles(rootDir, { maxDepth = 6 } = {}) {
  const results = [];
  function walk(curr, depth) {
    if (depth > maxDepth || !fs.existsSync(curr)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (SKIP_EXTRACT_SEGMENTS.has(entry.name)) continue;
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  }
  walk(rootDir, 0);
  return results;
}

function detectDartImports(dir) {
  const pkgs = new Set();
  for (const full of walkFiles(dir, { maxDepth: 8 })) {
    if (!full.endsWith('.dart')) continue;
    let txt = '';
    try {
      txt = fs.readFileSync(full, 'utf8');
    } catch (_) {
      continue;
    }
    const matches = txt.matchAll(/import\s+['"]package:([a-zA-Z0-9_]+)\//g);
    for (const m of matches) {
      if (m[1] !== 'flutter' && m[1] !== 'flutter_test') {
        pkgs.add(m[1]);
      }
    }
  }
  return [...pkgs];
}

function parsePubspecInfo(pubspecPath) {
  const raw = fs.readFileSync(pubspecPath, 'utf8');
  const nameMatch = raw.match(/^\s*name:\s*['"]?([a-zA-Z0-9_-]+)['"]?/m);
  const versionMatch = raw.match(/^\s*version:\s*['"]?([^\s#'"]+)['"]?/m);
  const hasFlutterSdk = /\bsdk:\s*flutter\b/m.test(raw);
  return {
    appName: nameMatch ? nameMatch[1] : 'flutterforge_app',
    version: versionMatch ? versionMatch[1] : '1.0.0+1',
    hasFlutterSdk
  };
}

function normalizePubspecCompatibility(pubspecPath) {
  if (!fs.existsSync(pubspecPath)) return;
  let raw = fs.readFileSync(pubspecPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let changed = false;

  // Widen legacy Dart 2/early-3 upper bounds so modern Flutter SDKs can resolve packages
  const updatedSdk = raw.replace(
    /^(\s*sdk:\s*['"]?>=\s*[0-9]+\.[0-9]+\.[0-9]+(?:\s+))<=?3\.[0-9]+\.[0-9]+(['"]?)/gm,
    '$1<4.0.0$2'
  );
  if (updatedSdk !== raw) {
    raw = updatedSdk;
    changed = true;
  }

  // Handle "^2.x.x" or "<3.0.0" sdk constraint
  const updatedCaret = raw
    .replace(/^(\s*sdk:\s*['"]?)\^2\.[0-9]+\.[0-9]+(['"]?)/gm, '$1>=2.12.0 <4.0.0$2')
    .replace(/^(\s*sdk:\s*['"]?)<3\.0\.0(['"]?)/gm, '$1>=2.12.0 <4.0.0$2');
  if (updatedCaret !== raw) {
    raw = updatedCaret;
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(pubspecPath, raw, 'utf8');
  }
}

function findAssetDirs(projectRoot) {
  const found = [];
  function scan(curr, relBase, depth) {
    if (depth > 2 || !fs.existsSync(curr)) return;
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_EXTRACT_SEGMENTS.has(entry.name)) continue;
      if (['lib', 'android', 'ios', 'web', 'linux', 'macos', 'windows', 'test'].includes(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (ASSET_DIR_NAMES.has(entry.name.toLowerCase())) {
        const innerFiles = walkFiles(path.join(curr, entry.name), { maxDepth: 4 });
        if (innerFiles.length > 0) {
          found.push(`${rel}/`);
        }
      }
      scan(path.join(curr, entry.name), rel, depth + 1);
    }
  }
  scan(projectRoot, '', 0);
  return [...new Set(found)].slice(0, 20);
}

function buildScaffoldPubspec(appName, detectedPkgs, assetDirs = []) {
  const safeName = String(appName || 'flutterforge_app')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+/, '') || 'flutterforge_app';

  const depsMap = new Map();
  depsMap.set('cupertino_icons', KNOWN_PLUGIN_VERSIONS.cupertino_icons);
  for (const line of (config.build?.defaultPlugins || [])) {
    const [pkg, ver] = line.split(':').map((s) => s.trim());
    if (pkg && ver) depsMap.set(pkg, ver);
  }
  for (const pkg of detectedPkgs) {
    if (!depsMap.has(pkg)) {
      depsMap.set(pkg, KNOWN_PLUGIN_VERSIONS[pkg] || 'any');
    }
  }

  const depLines = [...depsMap.entries()]
    .filter(([pkg]) => pkg !== safeName)
    .map(([pkg, ver]) => `  ${pkg}: ${ver}`)
    .join('\n');

  const assetsBlock = assetDirs.length
    ? `\n  assets:\n${assetDirs.map((d) => `    - ${d}`).join('\n')}\n`
    : '';

  return `name: ${safeName}
description: Generated by FlutterForge Bot
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: '>=3.0.0 <4.0.0'

dependencies:
  flutter:
    sdk: flutter
${depLines}

dev_dependencies:
  flutter_test:
    sdk: flutter
  flutter_lints: ^5.0.0

flutter:
  uses-material-design: true${assetsBlock}
`;
}

function collectPubspecCandidates(baseDir, depth = 0, out = []) {
  if (depth > 5 || !fs.existsSync(baseDir)) return out;
  const direct = path.join(baseDir, 'pubspec.yaml');
  if (fs.existsSync(direct)) {
    const info = parsePubspecInfo(direct);
    const hasLibMain = fs.existsSync(path.join(baseDir, 'lib', 'main.dart'));
    const hasLib = fs.existsSync(path.join(baseDir, 'lib'));
    const hasAndroid = fs.existsSync(path.join(baseDir, 'android'));
    const score = (info.hasFlutterSdk ? 100 : 0) + (hasLibMain ? 40 : 0) + (hasLib ? 20 : 0) + (hasAndroid ? 10 : 0) - depth * 5;
    out.push({ dir: baseDir, info, score, depth });
  }
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_EXTRACT_SEGMENTS.has(entry.name)) continue;
    collectPubspecCandidates(path.join(baseDir, entry.name), depth + 1, out);
  }
  return out;
}

function findBestPubspecRoot(baseDir) {
  const candidates = collectPubspecCandidates(baseDir);
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || a.depth - b.depth);
  return candidates[0].dir;
}

function unwrapSingleTopDirectory(dir) {
  let curr = dir;
  for (let i = 0; i < 4; i += 1) {
    const entries = fs.readdirSync(curr, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && e.name !== '__MACOSX');
    if (entries.length === 1 && entries[0].isDirectory()) {
      curr = path.join(curr, entries[0].name);
    } else {
      break;
    }
  }
  return curr;
}

function ensureMainEntrypoint(projectRoot) {
  const libDir = path.join(projectRoot, 'lib');
  if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true });
  const mainPath = path.join(libDir, 'main.dart');
  if (fs.existsSync(mainPath)) return true;

  // Move root .dart files into lib/ if no lib/main.dart exists yet
  for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.dart')) {
      const targetName = entry.name === 'main.dart' ? 'main.dart' : entry.name;
      fs.renameSync(path.join(projectRoot, entry.name), path.join(libDir, targetName));
    }
  }
  if (fs.existsSync(mainPath)) return true;

  // Look for any .dart file inside lib/ containing main()
  const dartFiles = walkFiles(libDir, { maxDepth: 4 }).filter((f) => f.endsWith('.dart'));
  if (!dartFiles.length) return false;

  const entryFile = dartFiles.find((f) => {
    try {
      const txt = fs.readFileSync(f, 'utf8');
      return /\b(?:Future<\s*void\s*>|void)\s+main\s*\(/.test(txt);
    } catch (_) {
      return false;
    }
  }) || dartFiles[0];

  const relImport = path.relative(libDir, entryFile).replace(/\\/g, '/');
  const content = fs.readFileSync(entryFile, 'utf8');
  if (/\b(?:Future<\s*void\s*>|void)\s+main\s*\(/.test(content)) {
    fs.writeFileSync(
      mainPath,
      `import '${relImport}' as entry;\n\nvoid main() => entry.main();\n`,
      'utf8'
    );
  } else {
    // Copy single loose dart file directly to main.dart if no main() detected
    fs.renameSync(entryFile, mainPath);
  }
  return true;
}

function extractZipFileSafe(zipFilePath, extractDir) {
  const pyExtract = [
    'import os, sys, zipfile, shutil',
    'zip_path, dest_dir = sys.argv[1], os.path.realpath(sys.argv[2])',
    'skip = {".git", ".dart_tool", "build", "node_modules", ".idea", ".gradle", "__MACOSX"}',
    'with zipfile.ZipFile(zip_path, "r") as zf:',
    '    for info in zf.infolist():',
    '        if info.is_dir(): continue',
    '        clean = info.filename.replace("\\\\", "/").lstrip("/")',
    '        if not clean: continue',
    '        segs = [s for s in clean.split("/") if s]',
    '        if any(s in skip or s == ".." for s in segs): continue',
    '        target = os.path.realpath(os.path.join(dest_dir, clean))',
    '        if not target.startswith(dest_dir + os.sep): continue',
    '        os.makedirs(os.path.dirname(target), exist_ok=True)',
    '        with zf.open(info, "r") as src, open(target, "wb") as dst:',
    '            shutil.copyfileobj(src, dst, 1024 * 1024)'
  ].join('\n');
  require('child_process').execFileSync('python3', ['-c', pyExtract, zipFilePath, extractDir], { stdio: 'pipe' });
}

function zipDirectoryToFile(srcDir, outZipPath) {
  const pyZip = [
    'import os, sys, zipfile',
    'src_dir, out_zip = os.path.realpath(sys.argv[1]), sys.argv[2]',
    'skip = {".git", ".dart_tool", "build", "node_modules", ".idea", ".gradle", "__MACOSX"}',
    'with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as zf:',
    '    for root, dirs, files in os.walk(src_dir):',
    '        dirs[:] = [d for d in dirs if d not in skip]',
    '        for fn in files:',
    '            full = os.path.join(root, fn)',
    '            rel = os.path.relpath(full, src_dir).replace("\\\\", "/")',
    '            zf.write(full, rel)'
  ].join('\n');
  require('child_process').execFileSync('python3', ['-c', pyZip, srcDir, outZipPath], { stdio: 'pipe' });
  return outZipPath;
}

function prepareProjectWorkspace({ fileBuffer, filePath, fileName }) {
  const workDir = path.join(os.tmpdir(), `ff-work-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const extractDir = path.join(workDir, 'src');
  fs.mkdirSync(extractDir, { recursive: true });

  const ext = path.extname(String(fileName || filePath || '')).toLowerCase();
  const baseTitle = path.basename(String(fileName || filePath || 'flutter_app'), ext).replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutterforge_app';

  if (ext === '.zip') {
    if (filePath && fs.existsSync(filePath)) {
      const sizeBytes = fs.statSync(filePath).size;
      if (sizeBytes > 32 * 1024 * 1024) {
        extractZipFileSafe(filePath, extractDir);
      } else {
        const zip = new AdmZip(filePath);
        const resolvedBase = path.resolve(extractDir);
        for (const entry of zip.getEntries()) {
          if (entry.isDirectory) continue;
          const cleanName = String(entry.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
          if (!cleanName) continue;
          const segments = cleanName.split('/').filter(Boolean);
          if (segments.some((seg) => SKIP_EXTRACT_SEGMENTS.has(seg))) continue;

          const target = path.resolve(extractDir, cleanName);
          if (!target.startsWith(resolvedBase + path.sep)) continue;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, entry.getData());
        }
      }
    } else {
      const zip = new AdmZip(fileBuffer);
      const resolvedBase = path.resolve(extractDir);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const cleanName = String(entry.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanName) continue;
        const segments = cleanName.split('/').filter(Boolean);
        if (segments.some((seg) => SKIP_EXTRACT_SEGMENTS.has(seg))) continue;

        const target = path.resolve(extractDir, cleanName);
        if (!target.startsWith(resolvedBase + path.sep)) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.getData());
      }
    }

    const foundRoot = findBestPubspecRoot(extractDir);
    if (foundRoot) {
      normalizePubspecCompatibility(path.join(foundRoot, 'pubspec.yaml'));
      ensureMainEntrypoint(foundRoot);
      const info = parsePubspecInfo(path.join(foundRoot, 'pubspec.yaml'));
      return { workDir, projectDir: foundRoot, ...info };
    }

    // No pubspec.yaml found -> handle unwrapped folder with .dart files + assets
    const rootCandidate = unwrapSingleTopDirectory(extractDir);
    const allDart = walkFiles(rootCandidate, { maxDepth: 6 }).filter((f) => f.endsWith('.dart'));
    if (!allDart.length) {
      throw new Error('File ZIP tidak berisi pubspec.yaml maupun kode Flutter (.dart).');
    }

    ensureMainEntrypoint(rootCandidate);
    const detected = detectDartImports(rootCandidate);
    const assetDirs = findAssetDirs(rootCandidate);
    const pubspecPath = path.join(rootCandidate, 'pubspec.yaml');
    fs.writeFileSync(pubspecPath, buildScaffoldPubspec(baseTitle, detected, assetDirs), 'utf8');
    const info = parsePubspecInfo(pubspecPath);
    return { workDir, projectDir: rootCandidate, ...info };
  }

  if (ext === '.dart') {
    const libDir = path.join(extractDir, 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    if (filePath && fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, path.join(libDir, 'main.dart'));
    } else {
      fs.writeFileSync(path.join(libDir, 'main.dart'), fileBuffer);
    }
    const detected = detectDartImports(extractDir);
    const pubspecPath = path.join(extractDir, 'pubspec.yaml');
    fs.writeFileSync(pubspecPath, buildScaffoldPubspec(baseTitle, detected, []), 'utf8');
    const info = parsePubspecInfo(pubspecPath);
    return { workDir, projectDir: extractDir, ...info };
  }

  throw new Error('Format file tidak didukung. Kirim arsip .zip proyek Flutter atau file .dart.');
}

function cleanupStaleWorkDirs(maxAgeMs = 2 * 60 * 60 * 1000) {
  try {
    const tmp = os.tmpdir();
    const now = Date.now();
    for (const entry of fs.readdirSync(tmp, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('ff-work-')) continue;
      const full = path.join(tmp, entry.name);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch (_) {}
    }
  } catch (_) {}
}

function isBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase().trim();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1' || h === '[::1]') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^0\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  return false;
}

function parseRemoteSource(rawInput) {
  const text = String(rawInput || '').trim();
  if (!/^https?:\/\/\S+$/i.test(text)) return null;

  let u;
  try {
    u = new URL(text);
  } catch (_) {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol) || isBlockedHost(u.hostname)) {
    throw new Error('URL tidak valid atau mengarah ke jaringan privat/lokal.');
  }

  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '');

  // Google Drive file link -> gdrive
  const gdMatch = text.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([a-zA-Z0-9_-]{10,})/i);
  if (gdMatch) {
    return {
      kind: 'gdrive',
      url: `https://drive.google.com/uc?export=download&id=${gdMatch[1]}`,
      branch: '',
      appName: 'flutter_gdrive_app'
    };
  }

  // GitHub repo / tree link (unless direct archive zip/release download)
  if ((host === 'github.com' || host === 'www.github.com') && !/\.(zip|tar\.gz|tgz)$/i.test(pathname) && !pathname.includes('/archive/') && !pathname.includes('/releases/download/')) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const owner = parts[0];
      const repo = parts[1].replace(/\.git$/i, '');
      const branch = (parts[2] === 'tree' && parts[3]) ? parts.slice(3).join('/') : '';
      return {
        kind: 'git',
        url: `https://github.com/${owner}/${repo}.git`,
        branch,
        appName: repo.replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutterforge_app'
      };
    }
  }

  // GitLab repo / tree link
  if ((host === 'gitlab.com' || host.endsWith('.gitlab.com')) && !/\.(zip|tar\.gz|tgz)$/i.test(pathname) && !pathname.includes('/-/archive/')) {
    const cleanPath = pathname.replace(/\.git$/i, '');
    const treeIdx = cleanPath.indexOf('/-/tree/');
    const repoPath = (treeIdx >= 0 ? cleanPath.slice(0, treeIdx) : cleanPath).replace(/^\/+|\/+$/g, '');
    const branch = treeIdx >= 0 ? cleanPath.slice(treeIdx + 8).split('/')[0] : '';
    const repoName = repoPath.split('/').pop() || 'flutterforge_app';
    if (repoPath.includes('/')) {
      return {
        kind: 'git',
        url: `${u.origin}/${repoPath}.git`,
        branch,
        appName: repoName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutterforge_app'
      };
    }
  }

  // Bitbucket repo / src link
  if (host === 'bitbucket.org' && !/\.(zip|tar\.gz|tgz)$/i.test(pathname) && !pathname.includes('/get/')) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const owner = parts[0];
      const repo = parts[1].replace(/\.git$/i, '');
      const branch = (parts[2] === 'src' && parts[3]) ? parts[3] : '';
      return {
        kind: 'git',
        url: `https://bitbucket.org/${owner}/${repo}.git`,
        branch,
        appName: repo.replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutterforge_app'
      };
    }
  }

  // Generic .git repository
  if (/\.git$/i.test(pathname)) {
    const repo = path.basename(pathname, '.git').replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutterforge_app';
    return {
      kind: 'git',
      url: text,
      branch: '',
      appName: repo
    };
  }

  // Dropbox share link -> force dl=1
  if (host.includes('dropbox.com')) {
    u.searchParams.set('dl', '1');
    const name = path.basename(pathname, path.extname(pathname)).replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutter_dropbox_app';
    return {
      kind: 'zip_url',
      url: u.toString(),
      branch: '',
      appName: name
    };
  }

  // Direct ZIP / archive URL
  const baseName = path.basename(pathname, path.extname(pathname)).replace(/[^a-zA-Z0-9_-]/g, '_') || 'flutter_remote_app';
  return {
    kind: 'zip_url',
    url: u.toString(),
    branch: '',
    appName: baseName
  };
}

function getDirectorySizeBytes(dir) {
  let total = 0;
  for (const f of walkFiles(dir, { maxDepth: 10 })) {
    try {
      total += fs.statSync(f).size;
    } catch (_) {}
  }
  return total;
}

function inspectProject(projectDir) {
  const pubPath = path.join(projectDir, 'pubspec.yaml');
  const hasPubspec = fs.existsSync(pubPath);
  const info = hasPubspec ? parsePubspecInfo(pubPath) : { appName: 'flutterforge_app', version: '1.0.0+1', hasFlutterSdk: false };
  const pubRaw = hasPubspec ? fs.readFileSync(pubPath, 'utf8') : '';

  const sdkMatch = pubRaw.match(/^\s*sdk:\s*['"]?([^'"#\r\n]+)['"]?/m);
  const sdkConstraint = sdkMatch ? sdkMatch[1].trim() : '-';

  const allFiles = walkFiles(projectDir, { maxDepth: 8 });
  const dartFiles = allFiles.filter((f) => f.endsWith('.dart'));
  const totalSizeBytes = allFiles.reduce((acc, f) => {
    try { return acc + fs.statSync(f).size; } catch (_) { return acc; }
  }, 0);

  const hasLibMain = fs.existsSync(path.join(projectDir, 'lib', 'main.dart'));
  const hasAndroidGradle = fs.existsSync(path.join(projectDir, 'android', 'app', 'build.gradle'))
    || fs.existsSync(path.join(projectDir, 'android', 'app', 'build.gradle.kts'));
  const hasWeb = fs.existsSync(path.join(projectDir, 'web', 'index.html'));
  const hasIos = fs.existsSync(path.join(projectDir, 'ios'));

  let androidAppId = '-';
  let androidMinSdk = '-';
  let androidFlavors = [];
  for (const gp of ['android/app/build.gradle.kts', 'android/app/build.gradle']) {
    const full = path.join(projectDir, gp);
    if (!fs.existsSync(full)) continue;
    const gtxt = fs.readFileSync(full, 'utf8');
    const idM = gtxt.match(/applicationId\s*(?:=|\s)\s*['"]([^'"]+)['"]/);
    if (idM) androidAppId = idM[1];
    const minM = gtxt.match(/minSdk(?:Version)?\s*(?:=|\(|\s)\s*(flutter\.minSdkVersion|\d+)/);
    if (minM) androidMinSdk = minM[1];
    const flavBlock = gtxt.match(/productFlavors\s*\{([\s\S]*?)\n\s*\}/);
    if (flavBlock) {
      const fMatches = [...flavBlock[1].matchAll(/^\s*(?:create\s*\(\s*['"]|['"]?)([a-zA-Z0-9_]+)(?:['"]\s*\))?\s*\{/gm)];
      androidFlavors = fMatches.map((m) => m[1]).filter((n) => n && n !== 'productFlavors');
    }
    break;
  }

  const detectedPkgs = detectDartImports(projectDir);
  const warnings = [];
  if (!hasAndroidGradle) warnings.push('Folder android/ tidak ditemukan (akan di-scaffold otomatis saat build)');
  if (!hasLibMain) warnings.push('lib/main.dart tidak standar (entrypoint akan dipetakan otomatis)');
  if (androidFlavors.length) warnings.push(`Terdeteksi productFlavors: ${androidFlavors.join(', ')}`);
  if (totalSizeBytes > 45 * 1024 * 1024) warnings.push('Ukuran sumber besar; output APK otomatis dioptimalkan agar muat dikirim langsung');

  return {
    appName: info.appName,
    version: info.version,
    hasPubspec,
    hasFlutterSdk: info.hasFlutterSdk,
    sdkConstraint,
    hasLibMain,
    hasAndroidGradle,
    hasWeb,
    hasIos,
    dartFileCount: dartFiles.length,
    totalFiles: allFiles.length,
    totalSizeBytes,
    dependenciesCount: detectedPkgs.length,
    sampleDeps: detectedPkgs.slice(0, 8),
    androidAppId,
    androidMinSdk,
    androidFlavors,
    warnings,
    ready: dartFiles.length > 0
  };
}

module.exports = {
  KNOWN_PLUGIN_VERSIONS,
  SKIP_EXTRACT_SEGMENTS,
  detectDartImports,
  parsePubspecInfo,
  normalizePubspecCompatibility,
  findBestPubspecRoot,
  buildScaffoldPubspec,
  extractZipFileSafe,
  zipDirectoryToFile,
  prepareProjectWorkspace,
  cleanupStaleWorkDirs,
  isBlockedHost,
  parseRemoteSource,
  getDirectorySizeBytes,
  inspectProject
};
