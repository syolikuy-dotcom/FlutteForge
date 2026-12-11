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

function assertSafePublicHttpUrl(rawInput) {
  const text = String(rawInput || '').trim();
  if (!/^https?:\/\/\S+$/i.test(text)) {
    throw new Error('Masukkan URL valid yang diawali http:// atau https://');
  }
  let u;
  try {
    u = new URL(text);
  } catch (_) {
    throw new Error('Format URL tidak valid.');
  }
  if (!['http:', 'https:'].includes(u.protocol) || isBlockedHost(u.hostname)) {
    throw new Error('URL tidak valid atau mengarah ke jaringan privat/lokal.');
  }
  return u;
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

// =========================================================
// PROJECT PATCHERS, WEB-TO-APK, GET WEBSITE, & ICON INSPECTOR
// =========================================================
function prepareMutableZipDir(inputZipPath) {
  const workDir = path.join(os.tmpdir(), `ff-patch-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const extractDir = path.join(workDir, 'src');
  fs.mkdirSync(extractDir, { recursive: true });
  extractZipFileSafe(inputZipPath, extractDir);
  const projectDir = findBestPubspecRoot(extractDir) || unwrapSingleTopDirectory(extractDir);
  return { workDir, extractDir, projectDir };
}

function escapeXmlText(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function patchZipAppName(inputZipPath, outZipPath, newAppName) {
  const cleanName = String(newAppName || '').replace(/[\r\n<>"]/g, '').trim().slice(0, 48);
  if (!cleanName) throw new Error('Nama aplikasi tidak boleh kosong.');
  const xmlName = escapeXmlText(cleanName);
  const { workDir, projectDir } = prepareMutableZipDir(inputZipPath);
  let changes = 0;
  try {
    const manifestPath = path.join(projectDir, 'android/app/src/main/AndroidManifest.xml');
    if (fs.existsSync(manifestPath)) {
      const mf = fs.readFileSync(manifestPath, 'utf8');
      const nextMf = mf.replace(/(<application[^>]*\bandroid:label\s*=\s*["'])([^"']+)(["'])/, `$1${xmlName}$3`);
      if (nextMf !== mf) {
        fs.writeFileSync(manifestPath, nextMf, 'utf8');
        changes += 1;
      }
    }
    const stringsXml = path.join(projectDir, 'android/app/src/main/res/values/strings.xml');
    if (fs.existsSync(stringsXml)) {
      const stxt = fs.readFileSync(stringsXml, 'utf8');
      const nextS = stxt.replace(/(<string\s+name=["']app_name["']>)[^<]*(<\/string>)/i, `$1${xmlName}$2`);
      if (nextS !== stxt) {
        fs.writeFileSync(stringsXml, nextS, 'utf8');
        changes += 1;
      }
    }
    const iosPlist = path.join(projectDir, 'ios/Runner/Info.plist');
    if (fs.existsSync(iosPlist)) {
      const ptxt = fs.readFileSync(iosPlist, 'utf8');
      const nextP = ptxt
        .replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/i, `$1${xmlName}$2`)
        .replace(/(<key>CFBundleName<\/key>\s*<string>)[^<]*(<\/string>)/i, `$1${xmlName}$2`);
      if (nextP !== ptxt) {
        fs.writeFileSync(iosPlist, nextP, 'utf8');
        changes += 1;
      }
    }
    const webHtml = path.join(projectDir, 'web/index.html');
    if (fs.existsSync(webHtml)) {
      const html = fs.readFileSync(webHtml, 'utf8');
      const nextHtml = html.replace(/<title>[^<]*<\/title>/i, `<title>${xmlName}</title>`);
      if (nextHtml !== html) {
        fs.writeFileSync(webHtml, nextHtml, 'utf8');
        changes += 1;
      }
    }
    const webManifest = path.join(projectDir, 'web/manifest.json');
    if (fs.existsSync(webManifest)) {
      try {
        const json = JSON.parse(fs.readFileSync(webManifest, 'utf8'));
        json.name = cleanName;
        json.short_name = cleanName.slice(0, 20);
        fs.writeFileSync(webManifest, JSON.stringify(json, null, 2), 'utf8');
        changes += 1;
      } catch (_) {}
    }
    for (const f of walkFiles(path.join(projectDir, 'lib'), { maxDepth: 5 })) {
      if (!f.endsWith('.dart')) continue;
      const src = fs.readFileSync(f, 'utf8');
      const next = src.replace(/((?:Material|Cupertino)App\s*\([\s\S]{0,200}?\btitle:\s*['"])([^'"]+)(['"])/g, `$1${cleanName.replace(/'/g, '')}$3`);
      if (next !== src) {
        fs.writeFileSync(f, next, 'utf8');
        changes += 1;
      }
    }
    zipDirectoryToFile(projectDir, outZipPath);
    return { outZipPath, newName: cleanName, changes };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function patchZipPackageId(inputZipPath, outZipPath, newPackageId) {
  const pkg = String(newPackageId || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(pkg)) {
    throw new Error('Format Package ID harus seperti com.namaapp.prod (minimal 2 segmen huruf kecil/angka/_).');
  }
  const { workDir, projectDir } = prepareMutableZipDir(inputZipPath);
  let changes = 0;
  try {
    let oldAppPkg = '';
    for (const rel of ['android/app/build.gradle', 'android/app/build.gradle.kts']) {
      const p = path.join(projectDir, rel);
      if (!fs.existsSync(p)) continue;
      const txt = fs.readFileSync(p, 'utf8');
      if (!oldAppPkg) {
        const mOld = txt.match(/(?:applicationId|\bnamespace)\s*(?:=|\s)\s*["']([^"']+)["']/);
        if (mOld) oldAppPkg = mOld[1].trim();
      }
      const nextTxt = txt
        .replace(/(applicationId\s*(?:=|\s)\s*["'])([^"']+)(["'])/g, `$1${pkg}$3`)
        .replace(/(\bnamespace\s*(?:=|\s)\s*["'])([^"']+)(["'])/g, `$1${pkg}$3`);
      if (nextTxt !== txt) {
        fs.writeFileSync(p, nextTxt, 'utf8');
        changes += 1;
      }
    }
    const manifestPath = path.join(projectDir, 'android/app/src/main/AndroidManifest.xml');
    if (fs.existsSync(manifestPath)) {
      const mf = fs.readFileSync(manifestPath, 'utf8');
      if (!oldAppPkg) {
        const mOld = mf.match(/<manifest[^>]*\bpackage\s*=\s*["']([^"']+)["']/);
        if (mOld) oldAppPkg = mOld[1].trim();
      }
      const nextMf = mf.replace(/(<manifest[^>]*\bpackage\s*=\s*["'])([^"']+)(["'])/, `$1${pkg}$3`);
      if (nextMf !== mf) {
        fs.writeFileSync(manifestPath, nextMf, 'utf8');
        changes += 1;
      }
    }

    // Relocate MainActivity.kt / MainActivity.java & sibling sources to match new package directory
    const newPkgRel = pkg.split('.').join('/');
    for (const langDir of ['android/app/src/main/kotlin', 'android/app/src/main/java']) {
      const baseLang = path.join(projectDir, langDir);
      if (!fs.existsSync(baseLang)) continue;
      for (const f of walkFiles(baseLang, { maxDepth: 8 })) {
        if (!/\.(?:kt|java)$/i.test(f)) continue;
        const raw = fs.readFileSync(f, 'utf8');
        const mPkg = raw.match(/^\s*package\s+([a-zA-Z0-9_.]+)\s*;?/m);
        const fileOldPkg = mPkg ? mPkg[1].trim() : oldAppPkg;
        const isMainActivity = path.basename(f).startsWith('MainActivity.');
        if (!isMainActivity && (!oldAppPkg || fileOldPkg !== oldAppPkg)) continue;

        const nextSrc = raw.replace(/^(\s*package\s+)([a-zA-Z0-9_.]+)(\s*;?)/m, `$1${pkg}$3`);
        const destFile = path.join(baseLang, newPkgRel, path.basename(f));
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.writeFileSync(destFile, nextSrc, 'utf8');
        if (path.resolve(destFile) !== path.resolve(f)) {
          try { fs.rmSync(f, { force: true }); } catch (_) {}
        }
        changes += 1;
      }
    }

    const iosPbx = path.join(projectDir, 'ios/Runner.xcodeproj/project.pbxproj');
    if (fs.existsSync(iosPbx)) {
      const pbx = fs.readFileSync(iosPbx, 'utf8');
      const nextPbx = pbx.replace(/(PRODUCT_BUNDLE_IDENTIFIER\s*=\s*)([^;]+)(;)/g, `$1${pkg}$3`);
      if (nextPbx !== pbx) {
        fs.writeFileSync(iosPbx, nextPbx, 'utf8');
        changes += 1;
      }
    }

    const pubPath = path.join(projectDir, 'pubspec.yaml');
    const dartPkgName = pkg.split('.').pop().replace(/[^a-z0-9_]/g, '_') || 'flutter_app';
    if (fs.existsSync(pubPath)) {
      const pub = fs.readFileSync(pubPath, 'utf8');
      const oldM = pub.match(/^\s*name:\s*['"]?([a-zA-Z0-9_-]+)['"]?/m);
      const oldPkg = oldM ? oldM[1] : null;
      const nextPub = pub.replace(/^(\s*name:\s*)['"]?[a-zA-Z0-9_-]+['"]?/m, `$1${dartPkgName}`);
      if (nextPub !== pub) {
        fs.writeFileSync(pubPath, nextPub, 'utf8');
        changes += 1;
      }
      if (oldPkg && oldPkg !== dartPkgName) {
        for (const f of walkFiles(path.join(projectDir, 'lib'), { maxDepth: 6 })) {
          if (!f.endsWith('.dart')) continue;
          const dtxt = fs.readFileSync(f, 'utf8');
          const rep = dtxt.replace(new RegExp(`package:${oldPkg}/`, 'g'), `package:${dartPkgName}/`);
          if (rep !== dtxt) {
            fs.writeFileSync(f, rep, 'utf8');
            changes += 1;
          }
        }
      }
    }
    zipDirectoryToFile(projectDir, outZipPath);
    return { outZipPath, packageId: pkg, dartPkgName, changes };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function patchZipDomain(inputZipPath, outZipPath, oldDomainOrUrl, newDomainOrUrl) {
  const oldStr = String(oldDomainOrUrl || '').trim();
  const newStr = String(newDomainOrUrl || '').trim();
  if (!oldStr || !newStr || oldStr.length < 3 || /[\r\n]/.test(newStr)) {
    throw new Error('Format domain lama & domain baru harus valid (minimal 3 karakter).');
  }
  const { workDir, projectDir } = prepareMutableZipDir(inputZipPath);
  let changes = 0;
  try {
    const escapedOld = oldStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escapedOld, 'g');
    for (const f of walkFiles(projectDir, { maxDepth: 6 })) {
      if (!/\.(?:dart|xml|json|yaml|gradle|kts|html|properties)$/i.test(f)) continue;
      const raw = fs.readFileSync(f, 'utf8');
      if (!re.test(raw)) continue;
      const next = raw.replace(re, newStr);
      if (next !== raw) {
        fs.writeFileSync(f, next, 'utf8');
        changes += 1;
      }
    }
    zipDirectoryToFile(projectDir, outZipPath);
    return { outZipPath, oldDomain: oldStr, newDomain: newStr, changes };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function patchZipThemeColor(inputZipPath, outZipPath, hexColorInput) {
  const hexMatch = String(hexColorInput || '').trim().match(/^#?([0-9a-fA-F]{6})$/);
  if (!hexMatch) {
    throw new Error('Format warna hex harus 6 digit, misalnya #2563EB atau 2563EB.');
  }
  const hexUpper = hexMatch[1].toUpperCase();
  const { workDir, projectDir } = prepareMutableZipDir(inputZipPath);
  let changes = 0;
  try {
    for (const f of walkFiles(path.join(projectDir, 'lib'), { maxDepth: 6 })) {
      if (!f.endsWith('.dart')) continue;
      const src = fs.readFileSync(f, 'utf8');
      const next = src
        .replace(/((?:seedColor|colorSchemeSeed|primaryColor|primarySwatch|backgroundColor)\s*:\s*(?:const\s+)?Color\s*\(\s*0x[0-9a-fA-F]{2})[0-9a-fA-F]{6}(\s*\))/g, `$1${hexUpper}$2`)
        .replace(/(ColorScheme\.fromSeed\s*\([\s\S]{0,120}?\bseedColor:\s*(?:const\s+)?Color\s*\(\s*0x[0-9a-fA-F]{2})[0-9a-fA-F]{6}(\s*\))/g, `$1${hexUpper}$2`);
      if (next !== src) {
        fs.writeFileSync(f, next, 'utf8');
        changes += 1;
      }
    }
    const resDir = path.join(projectDir, 'android/app/src/main/res');
    const colorsXml = path.join(resDir, 'values/colors.xml');
    if (fs.existsSync(colorsXml)) {
      const ctxt = fs.readFileSync(colorsXml, 'utf8');
      const nextC = ctxt.replace(/(<color[^>]*>)\s*#[0-9a-fA-F]{6}\s*(<\/color>)/gi, `$1#${hexUpper}$2`);
      if (nextC !== ctxt) {
        fs.writeFileSync(colorsXml, nextC, 'utf8');
        changes += 1;
      }
    } else if (fs.existsSync(resDir)) {
      fs.mkdirSync(path.dirname(colorsXml), { recursive: true });
      fs.writeFileSync(colorsXml, `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#${hexUpper}</color>\n</resources>\n`, 'utf8');
      changes += 1;
    }
    const webHtml = path.join(projectDir, 'web/index.html');
    if (fs.existsSync(webHtml)) {
      const htxt = fs.readFileSync(webHtml, 'utf8');
      const nextH = htxt.replace(/(<meta[^>]+name=["']theme-color["'][^>]+content=["'])#[0-9a-fA-F]{6}(["'])/gi, `$1#${hexUpper}$2`);
      if (nextH !== htxt) {
        fs.writeFileSync(webHtml, nextH, 'utf8');
        changes += 1;
      }
    }
    const webManifest = path.join(projectDir, 'web/manifest.json');
    if (fs.existsSync(webManifest)) {
      try {
        const json = JSON.parse(fs.readFileSync(webManifest, 'utf8'));
        json.theme_color = `#${hexUpper}`;
        fs.writeFileSync(webManifest, JSON.stringify(json, null, 2), 'utf8');
        changes += 1;
      } catch (_) {}
    }
    zipDirectoryToFile(projectDir, outZipPath);
    return { outZipPath, hexColor: `#${hexUpper}`, changes };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function convertAndResizePng(imageBuffer, sizePx) {
  try {
    const out = require('child_process').execFileSync(
      'convert',
      ['-', '-auto-orient', '-resize', `${sizePx}x${sizePx}^`, '-gravity', 'center', '-extent', `${sizePx}x${sizePx}`, 'png:-'],
      { input: imageBuffer, stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 }
    );
    if (Buffer.isBuffer(out) && out.length > 16) return out;
  } catch (_) {}
  return imageBuffer;
}

function patchZipIcon(inputZipPath, outZipPath, iconBuffer) {
  if (!Buffer.isBuffer(iconBuffer) || iconBuffer.length < 32) {
    throw new Error('File gambar icon tidak valid.');
  }
  const { workDir, projectDir } = prepareMutableZipDir(inputZipPath);
  let written = 0;
  try {
    const mipmaps = [
      ['mipmap-mdpi', 48],
      ['mipmap-hdpi', 72],
      ['mipmap-xhdpi', 96],
      ['mipmap-xxhdpi', 144],
      ['mipmap-xxxhdpi', 192]
    ];
    for (const [dirName, px] of mipmaps) {
      const targetDir = path.join(projectDir, 'android/app/src/main/res', dirName);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ic_launcher.png'), convertAndResizePng(iconBuffer, px));
      written += 1;
    }
    const webIconsDir = path.join(projectDir, 'web/icons');
    if (fs.existsSync(path.join(projectDir, 'web'))) {
      fs.mkdirSync(webIconsDir, { recursive: true });
      fs.writeFileSync(path.join(webIconsDir, 'Icon-192.png'), convertAndResizePng(iconBuffer, 192));
      fs.writeFileSync(path.join(webIconsDir, 'Icon-512.png'), convertAndResizePng(iconBuffer, 512));
      written += 2;
    }
    zipDirectoryToFile(projectDir, outZipPath);
    return { outZipPath, written };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function inspectEmojiAndIcons(inputPath, fileName = 'project.zip') {
  let workDir = null;
  try {
    const prepared = prepareProjectWorkspace({ filePath: inputPath, fileName });
    workDir = prepared.workDir;
    const pDir = prepared.projectDir;
    const files = walkFiles(pDir, { maxDepth: 8 });
    const iconFiles = files.filter((f) => /ic_launcher|icon|favicon/i.test(path.basename(f)) && /\.(?:png|jpg|jpeg|webp|svg|ico)$/i.test(f));
    const fontFiles = files.filter((f) => /\.(?:ttf|otf|woff2?)$/i.test(f));
    let emojiCount = 0;
    let materialIconsUsed = 0;
    for (const f of files) {
      if (!f.endsWith('.dart')) continue;
      const txt = fs.readFileSync(f, 'utf8');
      const emojis = txt.match(/\p{Extended_Pictographic}/gu);
      if (emojis) emojiCount += emojis.length;
      const mi = txt.match(/\bIcons\.[a-zA-Z0-9_]+\b/g);
      if (mi) materialIconsUsed += mi.length;
    }
    const pubTxt = fs.existsSync(path.join(pDir, 'pubspec.yaml')) ? fs.readFileSync(path.join(pDir, 'pubspec.yaml'), 'utf8') : '';
    const usesCupertino = /cupertino_icons/.test(pubTxt);
    const usesMaterial = /uses-material-design:\s*true/.test(pubTxt);
    return {
      appName: prepared.appName,
      iconCount: iconFiles.length,
      fontCount: fontFiles.length,
      emojiCount,
      materialIconsUsed,
      usesCupertino,
      usesMaterial,
      sampleIcons: iconFiles.slice(0, 5).map((f) => path.relative(pDir, f).replace(/\\/g, '/'))
    };
  } finally {
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

function generateWebToApkWorkspace({ url, appName = '' }) {
  const parsedUrl = assertSafePublicHttpUrl(url);
  const hostSlug = parsedUrl.hostname.replace(/^www\./, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'web_app';
  const cleanTitle = String(appName || parsedUrl.hostname.replace(/^www\./, '')).replace(/['"\\<>]/g, '').trim().slice(0, 40) || 'Web App';
  const pkgSlug = hostSlug.toLowerCase().slice(0, 28) || 'webapp';
  const workDir = path.join(os.tmpdir(), `ff-work-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const projectDir = path.join(workDir, 'project');
  fs.mkdirSync(path.join(projectDir, 'lib'), { recursive: true });

  const pubspec = `name: ${pkgSlug}
description: Generated Web2APK Flutter App
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: '>=3.0.0 <4.0.0'

dependencies:
  flutter:
    sdk: flutter
  webview_flutter: ^4.10.0

dev_dependencies:
  flutter_test:
    sdk: flutter

flutter:
  uses-material-design: true
`;

  const safeUrl = parsedUrl.toString().replace(/'/g, '');
  const mainDart = `import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const WebToApkApp());
}

class WebToApkApp extends StatelessWidget {
  const WebToApkApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '${cleanTitle.replace(/'/g, '')}',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: const Color(0xFF2563EB), useMaterial3: true),
      home: const WebShellPage(),
    );
  }
}

class WebShellPage extends StatefulWidget {
  const WebShellPage({super.key});

  @override
  State<WebShellPage> createState() => _WebShellPageState();
}

class _WebShellPageState extends State<WebShellPage> {
  late final WebViewController _controller;
  double _progress = 0;
  bool _hasError = false;

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (p) => setState(() => _progress = p / 100.0),
          onPageStarted: (_) => setState(() => _hasError = false),
          onPageFinished: (_) => setState(() => _progress = 1.0),
          onWebResourceError: (_) => setState(() {
            _hasError = true;
            _progress = 1.0;
          }),
        ),
      )
      ..loadRequest(Uri.parse('${safeUrl}'));
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop) return;
        if (await _controller.canGoBack()) {
          await _controller.goBack();
        }
      },
      child: Scaffold(
        body: SafeArea(
          child: Column(
            children: [
              if (_progress < 1.0) LinearProgressIndicator(value: _progress),
              Expanded(
                child: _hasError
                    ? Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(Icons.wifi_off, size: 48),
                            const SizedBox(height: 12),
                            const Text('Gagal memuat halaman'),
                            const SizedBox(height: 12),
                            FilledButton(
                              onPressed: () {
                                setState(() {
                                  _hasError = false;
                                  _progress = 0;
                                });
                                _controller.reload();
                              },
                              child: const Text('Muat Ulang'),
                            ),
                          ],
                        ),
                      )
                    : WebViewWidget(controller: _controller),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
`;

  fs.writeFileSync(path.join(projectDir, 'pubspec.yaml'), pubspec, 'utf8');
  fs.writeFileSync(path.join(projectDir, 'lib', 'main.dart'), mainDart, 'utf8');
  return {
    workDir,
    projectDir,
    appName: pkgSlug,
    title: cleanTitle,
    version: '1.0.0+1',
    url: parsedUrl.toString()
  };
}

async function fetchWebsiteSourceArchive(rawUrl) {
  const u = assertSafePublicHttpUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let htmlText = '';
  let statusCode = 0;
  try {
    const res = await fetch(u.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': 'FlutterForge-Bot/5.0' }
    });
    statusCode = res.status;
    if (!res.ok) throw new Error(`Website merespons HTTP ${res.status}`);
    htmlText = await res.text();
    if (htmlText.length > 5 * 1024 * 1024) {
      htmlText = htmlText.slice(0, 5 * 1024 * 1024);
    }
  } finally {
    clearTimeout(timer);
  }

  const titleMatch = htmlText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 80) : u.hostname;
  const rawLinks = [...htmlText.matchAll(/(?:href|src)\s*=\s*["']([^"']+\.(?:css|js|png|jpg|jpeg|svg|webp|json))["']/gi)]
    .map((m) => m[1])
    .filter(Boolean);
  const links = [...new Set(rawLinks)].slice(0, 50);

  const workDir = path.join(os.tmpdir(), `ff-websrc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const srcDir = path.join(workDir, 'site');
  const assetsDir = path.join(srcDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'index.html'), htmlText, 'utf8');

  let downloadedAssets = 0;
  for (const relLink of links.slice(0, 12)) {
    try {
      const targetUrl = new URL(relLink, u);
      if (targetUrl.origin !== u.origin) continue;
      assertSafePublicHttpUrl(targetUrl.toString());
      const aCtrl = new AbortController();
      const aTimer = setTimeout(() => aCtrl.abort(), 5000);
      try {
        const aRes = await fetch(targetUrl.toString(), { signal: aCtrl.signal, headers: { 'User-Agent': 'FlutterForge-Bot/5.0' } });
        if (!aRes.ok || typeof aRes.arrayBuffer !== 'function') continue;
        const buf = Buffer.from(await aRes.arrayBuffer());
        if (buf.length > 2 * 1024 * 1024) continue;
        const safeRel = targetUrl.pathname.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._/-]/g, '_') || `asset_${downloadedAssets}`;
        const outFile = path.resolve(assetsDir, safeRel);
        if (!outFile.startsWith(path.resolve(assetsDir) + path.sep)) continue;
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, buf);
        downloadedAssets += 1;
      } finally {
        clearTimeout(aTimer);
      }
    } catch (_) {}
  }

  fs.writeFileSync(
    path.join(srcDir, 'metadata.json'),
    JSON.stringify({ url: u.toString(), title: pageTitle, statusCode, assetLinks: links, downloadedAssets, fetchedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );
  const outZip = path.join(workDir, `${u.hostname.replace(/[^a-zA-Z0-9_-]/g, '_')}-source.zip`);
  zipDirectoryToFile(srcDir, outZip);
  return {
    workDir,
    zipPath: outZip,
    zipName: path.basename(outZip),
    sizeBytes: fs.statSync(outZip).size,
    pageTitle,
    assetCount: links.length,
    downloadedAssets,
    url: u.toString()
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
  assertSafePublicHttpUrl,
  parseRemoteSource,
  getDirectorySizeBytes,
  inspectProject,
  patchZipAppName,
  patchZipPackageId,
  patchZipDomain,
  patchZipThemeColor,
  patchZipIcon,
  inspectEmojiAndIcons,
  generateWebToApkWorkspace,
  fetchWebsiteSourceArchive
};
