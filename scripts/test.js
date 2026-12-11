'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const AdmZip = require('adm-zip');

const github = require('../lib/github');
const normalizer = require('../lib/normalizer');
const builderMod = require('../lib/builder');
const db = require('../lib/db');
const rich = require('../lib/rich');

const tmpCleanup = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpCleanup.push(dir);
  return dir;
}

async function runTests() {
  console.log('1. Verifying WORKFLOW_YAML indentation, single-APK policy, & decoded Python blocks...');
  const wfLines = github.WORKFLOW_YAML.split('\n');
  const jobsIdx = wfLines.findIndex((l) => l.trim() === 'jobs:');
  assert.ok(jobsIdx > 5, 'jobs: key must exist in WORKFLOW_YAML');
  assert.ok(github.WORKFLOW_YAML.includes('\non:\n  workflow_dispatch:\n'), 'workflow_dispatch trigger must exist');
  assert.ok(github.WORKFLOW_YAML.includes('source_url:'), 'source_url dispatch input must exist');
  assert.ok(github.WORKFLOW_YAML.includes('source_kind:'), 'source_kind dispatch input must exist');
  assert.ok(github.WORKFLOW_YAML.includes('source_branch:'), 'source_branch dispatch input must exist');
  assert.ok(!github.WORKFLOW_YAML.includes('OVERSIZED=1'), 'Must not auto-split release APKs into multiple files');

  for (let i = jobsIdx + 1; i < wfLines.length; i += 1) {
    const line = wfLines[i];
    if (line.trim() && !line.startsWith('  ')) {
      throw new Error(`Unindented YAML line ${i + 1} inside jobs: ${line}`);
    }
  }

  // Ensure no run: block contains GitHub ${{ }} expressions and every run: block stays well below 21k chars
  const runBlocks = [];
  for (let i = 0; i < wfLines.length; i += 1) {
    const m = wfLines[i].match(/^(\s+)run:\s*\|/);
    if (!m) continue;
    const baseIndent = m[1].length;
    const blockLines = [];
    for (let j = i + 1; j < wfLines.length; j += 1) {
      const l = wfLines[j];
      if (!l.trim()) {
        blockLines.push(l);
        continue;
      }
      const lead = l.match(/^(\s*)/)[1].length;
      if (lead <= baseIndent) break;
      blockLines.push(l);
    }
    runBlocks.push(blockLines.join('\n'));
  }
  assert.ok(!github.WORKFLOW_YAML.includes('cache: "gradle"') && !github.WORKFLOW_YAML.includes("cache: 'gradle'"), 'setup-java must not use cache: gradle (breaks remote/dart/no-android projects)');
  assert.ok(github.WORKFLOW_YAML.includes('--target-platform android-arm64'), 'WORKFLOW_YAML must auto-optimize >47.7MB APKs to arm64 for direct Telegram delivery');
  assert.ok(!github.publishReleaseFallback, 'publishReleaseFallback must be removed');
  assert.ok(runBlocks.length >= 6, `Expected >=6 run: blocks in WORKFLOW_YAML, got ${runBlocks.length}`);
  for (const block of runBlocks) {
    assert.ok(!block.includes('${{'), 'run: blocks must use env vars instead of ${{ }} expressions to avoid GitHub 21000-char limit');
    assert.ok(block.length < 16000, `run: block too large (${block.length} chars >= 16000)`);
  }

  assert.ok(github.WORKFLOW_YAML.includes('build_flags:'), 'build_flags dispatch input must exist');
  assert.ok(github.WORKFLOW_YAML.includes('flutter_channel:'), 'flutter_channel dispatch input must exist');
  assert.ok(github.WORKFLOW_YAML.includes('flutter build web --release'), 'WORKFLOW_YAML must support Flutter Web ZIP builds');

  const pyBlocks = [...github.WORKFLOW_YAML.matchAll(/echo "([A-Za-z0-9+/=]+)" \| base64 -d (?:\| python3 -|> \/tmp\/ff_heal(?:_v2)?\.py)/g)];
  assert.strictEqual(pyBlocks.length, 7, `Expected 7 base64 Python blocks in WORKFLOW_YAML, got ${pyBlocks.length}`);
  const pyDir = makeTmp('ff-pycheck-');
  const pyMeta = pyBlocks.map((b, i) => {
    const code = Buffer.from(b[1], 'utf8').toString('utf8');
    const decoded = Buffer.from(b[1], 'base64').toString('utf8');
    const f = path.join(pyDir, `block_${i}.py`);
    fs.writeFileSync(f, decoded, 'utf8');
    return { file: f, code: decoded, b64: code };
  });
  const pyFiles = pyMeta.map((m) => m.file);
  execFileSync('python3', ['-m', 'py_compile', ...pyFiles], { stdio: 'pipe' });
  console.log('   OK: YAML indentation clean, Web & single-APK policy verified, and all 7 base64 Python blocks compile cleanly.');

  console.log('2. Testing Python Android alignment & expanded self-healing scripts against mock projects...');
  const prePubFile = pyMeta.find((m) => m.code.includes('Normalized pubspec.yaml SDK constraint'))?.file;
  const alignFile = pyMeta.find((m) => m.code.includes("'/tmp/ff_tpl/android'"))?.file;
  const pubRescueFile = pyMeta.find((m) => m.code.includes('dependency_overrides'))?.file;
  const selfHealFile = pyMeta.find((m) => m.code.includes('Namespace not specified'))?.file;
  assert.ok(prePubFile && alignFile && pubRescueFile && selfHealFile, 'Must find all Python helper scripts by content marker');

  const simDir = makeTmp('ff-sim-');
  const simTplAndroid = path.join(simDir, 'tpl_android');
  const simProj = path.join(simDir, 'proj');
  fs.mkdirSync(path.join(simTplAndroid, 'gradle/wrapper'), { recursive: true });
  fs.writeFileSync(path.join(simTplAndroid, 'gradle/wrapper/gradle-wrapper.properties'), 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.3.1-all.zip\n');
  fs.writeFileSync(path.join(simTplAndroid, 'settings.gradle.kts'), 'plugins {\n    id("com.android.application") version "9.0.0" apply false\n    id("org.jetbrains.kotlin.android") version "2.2.20" apply false\n}\n');
  fs.writeFileSync(path.join(simTplAndroid, 'gradle.properties'), 'org.gradle.jvmargs=-Xmx4G\nandroid.useAndroidX=true\n');

  fs.mkdirSync(path.join(simProj, 'android/gradle/wrapper'), { recursive: true });
  fs.mkdirSync(path.join(simProj, 'android/app/src/main'), { recursive: true });
  fs.writeFileSync(path.join(simProj, 'android/app/src/main/AndroidManifest.xml'), '<manifest package="com.test.sim"><application><activity android:name=".MainActivity"><intent-filter><action android:name="android.intent.action.MAIN"/></intent-filter></activity></application></manifest>');
  fs.writeFileSync(path.join(simProj, 'pubspec.yaml'), 'name: sim_app\nenvironment:\n  sdk: ">=2.17.0 <3.0.0"\nflutter:\n  assets:\n    - assets/images/\n');
  fs.writeFileSync(path.join(simProj, 'android/gradle/wrapper/gradle-wrapper.properties'), 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.11.1-all.zip\n');
  fs.writeFileSync(path.join(simProj, 'android/settings.gradle'), 'plugins {\n    id "com.android.application" version "8.3.0" apply false\n    id "org.jetbrains.kotlin.android" version "1.9.22" apply false\n}\n');
  fs.writeFileSync(path.join(simProj, 'android/build.gradle'), 'dependencies {\n    classpath "com.android.tools.build:gradle:8.3.0"\n    ext.kotlin_version = "1.9.22"\n}\n');
  fs.writeFileSync(path.join(simProj, 'android/gradle.properties'), '');
  fs.writeFileSync(path.join(simProj, 'android/app/build.gradle'), 'android {\n  compileSdk 33\n  ndkVersion "25.1.8937393"\n  defaultConfig {\n    minSdk 21\n    applicationId "com.test.sim"\n  }\n  flavorDimensions "env"\n  productFlavors {\n    prod {}\n  }\n  buildTypes {\n    release {\n      signingConfig signingConfigs.release\n    }\n  }\n}\n');

  // Execute PY_PRE_PUBSPEC inside simProj
  execFileSync('python3', [prePubFile], { cwd: simProj, stdio: 'pipe' });
  assert.ok(fs.existsSync(path.join(simProj, 'assets/images')), 'Missing asset dir should be auto-created');
  assert.ok(fs.readFileSync(path.join(simProj, 'pubspec.yaml'), 'utf8').includes('<4.0.0'), 'SDK constraint should widen to <4.0.0');

  // Execute PY_PUB_RESCUE inside simProj
  execFileSync('python3', [pubRescueFile], { cwd: simProj, stdio: 'pipe' });
  assert.ok(fs.readFileSync(path.join(simProj, 'pubspec.yaml'), 'utf8').includes('dependency_overrides:'), 'PY_PUB_RESCUE must add dependency_overrides');

  // Execute PY_ANDROID_ALIGN with /tmp/ff_tpl patched to simTplAndroid
  const patchedAlign = fs.readFileSync(alignFile, 'utf8').replace("'/tmp/ff_tpl/android'", JSON.stringify(simTplAndroid));
  fs.writeFileSync(path.join(simDir, 'block_align_test.py'), patchedAlign, 'utf8');
  execFileSync('python3', [path.join(simDir, 'block_align_test.py')], { cwd: simProj, stdio: 'pipe' });

  assert.ok(fs.readFileSync(path.join(simProj, 'android/gradle/wrapper/gradle-wrapper.properties'), 'utf8').includes('9.3.1'), 'Gradle wrapper should align to 9.3.1');
  assert.ok(fs.readFileSync(path.join(simProj, 'android/settings.gradle'), 'utf8').includes('9.0.0'), 'settings.gradle AGP should align to 9.0.0');
  assert.ok(fs.readFileSync(path.join(simProj, 'android/settings.gradle'), 'utf8').includes('2.2.20'), 'settings.gradle Kotlin should align to 2.2.20');
  assert.ok(fs.readFileSync(path.join(simProj, 'android/build.gradle'), 'utf8').includes('gradle:9.0.0'), 'root build.gradle AGP should align to 9.0.0');
  assert.ok(fs.readFileSync(path.join(simProj, 'android/app/build.gradle'), 'utf8').includes('signingConfigs.debug'), 'Missing key.properties should switch release signing to debug');

  // Test PY_SELF_HEAL (namespace, desugaring, minSdk, compileSdk, multidex, google-services.json, android:exported, ndkVersion, flavor, tree-shake)
  const fakePluginDir = path.join(simProj, 'android/fake_plugin');
  fs.mkdirSync(path.join(fakePluginDir, 'src/main'), { recursive: true });
  fs.writeFileSync(path.join(fakePluginDir, 'src/main/AndroidManifest.xml'), '<manifest package="com.example.fakeplugin"/>');
  fs.writeFileSync(path.join(fakePluginDir, 'build.gradle'), 'android {\n  compileSdk 33\n}\n');
  const fakeErrLog = path.join(simDir, 'err.log');
  fs.writeFileSync(fakeErrLog, [
    'Namespace not specified. Specify a namespace in the module\'s build file.',
    'Dependency requires core library desugaring to be enabled.',
    'Manifest merger failed : uses-sdk:minSdkVersion 21 cannot be smaller than version 24 declared in library',
    'One or more issues found when checking AAR metadata values: requires libraries and applications that depend on it to compile against version 35 or later',
    'Cannot fit requested classes in a single dex file',
    'File google-services.json is missing',
    'android:exported needs to be explicitly specified for element <activity>',
    'No version of NDK matched the requested version 25.1.8937393',
    'Cannot choose between the following dimensions of flavor: prod',
    'This application cannot tree shake icons fonts'
  ].join('\n'));
  execFileSync('python3', [selfHealFile, fakeErrLog], { cwd: simProj, stdio: 'pipe' });
  const healedPluginGradle = fs.readFileSync(path.join(fakePluginDir, 'build.gradle'), 'utf8');
  const healedAppGradle = fs.readFileSync(path.join(simProj, 'android/app/build.gradle'), 'utf8');
  const healedManifest = fs.readFileSync(path.join(simProj, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.ok(healedPluginGradle.includes('namespace "com.example.fakeplugin"'), 'Plugin missing namespace should be injected');
  assert.ok(healedAppGradle.includes('minSdk 24'), 'minSdk should be bumped to 24');
  assert.ok(healedAppGradle.includes('compileSdk 36'), 'compileSdk should be bumped to 36');
  assert.ok(healedAppGradle.includes('coreLibraryDesugaringEnabled true'), 'Desugaring should be enabled');
  assert.ok(healedAppGradle.includes('multiDexEnabled true'), 'MultiDex should be enabled');
  assert.ok(healedAppGradle.includes('flutter.ndkVersion'), 'Broken NDK version should switch to flutter.ndkVersion');
  assert.ok(fs.existsSync(path.join(simProj, 'android/app/google-services.json')), 'Placeholder google-services.json should be created');
  assert.ok(healedManifest.includes('android:exported="true"'), 'Android 12+ android:exported should be injected');
  assert.ok(fs.existsSync('/tmp/ff_tree_shake'), 'no-tree-shake marker file should be created');
  try { fs.rmSync('/tmp/ff_tree_shake', { force: true }); } catch (_) {}
  console.log('   OK: Python alignment & expanded self-healing scripts passed all assertions.');

  console.log('3. Testing universal normalizer & 2GB URL parser / disk zip helpers...');
  // 3a: Single .dart file
  const dartRes = normalizer.prepareProjectWorkspace({
    fileBuffer: Buffer.from("import 'package:flutter/material.dart';\nimport 'package:dio/dio.dart';\nimport 'package:just_audio/just_audio.dart';\nvoid main() => runApp(const SizedBox());"),
    fileName: 'My Cool App.dart'
  });
  tmpCleanup.push(dartRes.workDir);
  const dartPub = fs.readFileSync(path.join(dartRes.projectDir, 'pubspec.yaml'), 'utf8');
  assert.ok(dartPub.includes('dio:'), 'Should detect dio import');
  assert.ok(dartPub.includes('just_audio:'), 'Should detect just_audio import');

  // 3b: Nested monorepo ZIP + Windows backslashes + path traversal + build/ skip
  const zip1 = new AdmZip();
  zip1.addFile('../../evil.txt', Buffer.from('bad'));
  zip1.addFile('repo-main/helper_pkg/pubspec.yaml', Buffer.from('name: helper_pkg\nversion: 1.0.0\n'));
  zip1.addFile('repo-main/app_flutter/pubspec.yaml', Buffer.from('name: lunar_app\nversion: 2.0.0\nenvironment:\n  sdk: ">=2.18.0 <3.0.0"\ndependencies:\n  flutter:\n    sdk: flutter\n'));
  zip1.addFile('repo-main\\app_flutter\\lib\\main.dart', Buffer.from('void main() {}'));
  zip1.addFile('repo-main/app_flutter/build/junk.bin', Buffer.from('junk'));
  const zipRes1 = normalizer.prepareProjectWorkspace({ fileBuffer: zip1.toBuffer(), fileName: 'repo.zip' });
  tmpCleanup.push(zipRes1.workDir);
  assert.strictEqual(zipRes1.appName, 'lunar_app', 'Should pick Flutter app pubspec over helper package');
  assert.ok(!fs.existsSync(path.join(zipRes1.projectDir, 'build')), 'Should skip build/ directory');
  assert.ok(fs.readFileSync(path.join(zipRes1.projectDir, 'pubspec.yaml'), 'utf8').includes('<4.0.0'), 'Should normalize SDK constraint');

  // 3c: Disk filePath + zipDirectoryToFile roundtrip
  const outZipDisk = path.join(simDir, 'roundtrip.zip');
  normalizer.zipDirectoryToFile(zipRes1.projectDir, outZipDisk);
  assert.ok(fs.existsSync(outZipDisk) && fs.statSync(outZipDisk).size > 0, 'zipDirectoryToFile must produce non-empty zip');
  const diskRes = normalizer.prepareProjectWorkspace({ filePath: outZipDisk, fileName: 'roundtrip.zip' });
  tmpCleanup.push(diskRes.workDir);
  assert.strictEqual(diskRes.appName, 'lunar_app', 'filePath prepareProjectWorkspace should preserve appName');

  // 3d: ZIP without pubspec.yaml (loose .dart + assets folder inside wrapper)
  const zip2 = new AdmZip();
  zip2.addFile('wrapper/app_entry.dart', Buffer.from("import 'package:flutter_svg/flutter_svg.dart';\nvoid main() {}"));
  zip2.addFile('wrapper/assets/icons/logo.png', Buffer.from('png'));
  const zipRes2 = normalizer.prepareProjectWorkspace({ fileBuffer: zip2.toBuffer(), fileName: 'loose.zip' });
  tmpCleanup.push(zipRes2.workDir);
  assert.ok(fs.existsSync(path.join(zipRes2.projectDir, 'lib/main.dart')), 'Should ensure lib/main.dart entrypoint exists');
  const pub2 = fs.readFileSync(path.join(zipRes2.projectDir, 'pubspec.yaml'), 'utf8');
  assert.ok(pub2.includes('flutter_svg:'), 'Should detect flutter_svg in loose dart zip');
  assert.ok(pub2.includes('assets/'), 'Should auto-declare assets folder in pubspec');

  // 3e: parseRemoteSource (GitHub, GitLab, Bitbucket, Drive, Dropbox) + SSRF checks
  const ghRepo = normalizer.parseRemoteSource('https://github.com/flutter/gallery/tree/main');
  assert.strictEqual(ghRepo.kind, 'git');
  assert.strictEqual(ghRepo.url, 'https://github.com/flutter/gallery.git');
  assert.strictEqual(ghRepo.branch, 'main');
  assert.strictEqual(ghRepo.appName, 'gallery');

  const glRepo = normalizer.parseRemoteSource('https://gitlab.com/team/flutter-app/-/tree/develop');
  assert.strictEqual(glRepo.kind, 'git');
  assert.strictEqual(glRepo.url, 'https://gitlab.com/team/flutter-app.git');
  assert.strictEqual(glRepo.branch, 'develop');

  const bbRepo = normalizer.parseRemoteSource('https://bitbucket.org/org/demo_app/src/master');
  assert.strictEqual(bbRepo.kind, 'git');
  assert.strictEqual(bbRepo.url, 'https://bitbucket.org/org/demo_app.git');
  assert.strictEqual(bbRepo.branch, 'master');

  const gdrive = normalizer.parseRemoteSource('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrSt/view?usp=sharing');
  assert.strictEqual(gdrive.kind, 'gdrive');
  assert.ok(gdrive.url.includes('id=1AbCdEfGhIjKlMnOpQrSt'));

  const dropbox = normalizer.parseRemoteSource('https://www.dropbox.com/s/xyz/my_project.zip?dl=0');
  assert.strictEqual(dropbox.kind, 'zip_url');
  assert.ok(dropbox.url.includes('dl=1'));

  // 3f: inspectProject
  const inspReport = normalizer.inspectProject(simProj);
  assert.strictEqual(inspReport.appName, 'sim_app');
  assert.strictEqual(inspReport.hasPubspec, true);
  assert.strictEqual(inspReport.hasAndroidGradle, true);
  assert.strictEqual(inspReport.androidAppId, 'com.test.sim');
  assert.ok(inspReport.androidFlavors.includes('prod'), 'inspectProject must detect Android productFlavors');

  assert.throws(() => normalizer.parseRemoteSource('http://127.0.0.1:8080/evil.zip'), /privat|lokal/i);
  assert.throws(() => normalizer.parseRemoteSource('http://10.0.0.5/secret.zip'), /privat|lokal/i);
  console.log('   OK: Normalizer, GitLab/Bitbucket/2GB URL parser, inspectProject, SSRF guard, and ZIP disk roundtrip passed.');

  console.log('4. Testing builder formatting, anti-spam single channel card, and role invariants...');
  assert.strictEqual(builderMod.formatBytes(1.5 * 1024 * 1024 * 1024), '1.50 GB');

  const hugeBadChars = "'<>&\"".repeat(200);
  const safeCap = builderMod.buildSafeErrorCaption({ id: 'FFTEST01', appName: 'Demo<App>', mode: 'release' }, 'Fail', hugeBadChars);
  assert.ok(safeCap.length <= 1000, `Escaped caption too long: ${safeCap.length}`);

  const stubRich = [];
  const origSettings = db.getSettings();
  const origSend = rich.send;
  const origEdit = rich.edit;

  rich.send = async (chatId, opts) => {
    stubRich.push({ op: 'send', chatId, opts });
    return { message_id: 777 };
  };
  rich.edit = async (chatId, messageId, opts) => {
    stubRich.push({ op: 'edit', chatId, messageId, opts });
    return true;
  };
  db.updateSettings({ notifyChannelId: '-100999888777', notif: { queued: true, progress: true, success: true } });

  try {
    const builder = builderMod.createBuilder({
      telegram: { sendDocument: async () => {} },
      rgbCallback: (label, data) => ({ text: label, callback_data: data }),
      isOwner: (id) => String(id) === '8809271296'
    });

    const failRes = await builder.notifyChannel('failed', '<h2>Test</h2>');
    assert.strictEqual(failRes, null, 'notifyChannel must return null for failed');

    const msgId = await builder.notifyChannel('queued', '<h2>Queue</h2>');
    assert.strictEqual(msgId, 777);
    const sameId = await builder.notifyChannel('progress', '<h2>Progress 50%</h2>', null, msgId);
    assert.strictEqual(sameId, 777, 'Channel progress must edit existing message ID');
    const doneId = await builder.notifyChannel('success', '<h2>Done</h2>', null, sameId);
    assert.strictEqual(doneId, 777, 'Channel success must edit existing message ID');
    assert.strictEqual(stubRich.filter((e) => e.op === 'send').length, 1, 'Channel must receive strictly 1 send');
    assert.strictEqual(stubRich.filter((e) => e.op === 'edit').length, 2, 'Channel progress & success must be in-place edits');

    const acctUser = db.getUserAccount('999001', false);
    const acctOwner = db.getUserAccount('8809271296', true);
    assert.strictEqual(acctUser.effectiveRole, 'user');
    assert.strictEqual(acctUser.unlimited, true);
    assert.strictEqual(acctOwner.effectiveRole, 'owner');
    assert.strictEqual(acctOwner.unlimited, true);

    const gStats = db.getGlobalBuildStats();
    assert.ok(
      typeof gStats.totalSuccess === 'number' && typeof gStats.totalFailed === 'number' && typeof gStats.successRate === 'string',
      'getGlobalBuildStats must return summary object'
    );
    assert.ok(builder.MODE_LABELS.web, 'MODE_LABELS must include Flutter Web (ZIP)');

    // Maintenance guard blocks non-owners cleanly with SERVER_BUSY:
    db.updateSettings({ maintenanceMode: true });
    await assert.rejects(
      builder.enqueueBuild({ userId: '999001', username: '@user', chatId: 999001, mode: 'release', fileBuffer: Buffer.from('void main(){}'), fileName: 'main.dart' }),
      /SERVER_BUSY:/
    );
  } finally {
    rich.send = origSend;
    rich.edit = origEdit;
    db.updateSettings({ notifyChannelId: origSettings.notifyChannelId, notif: origSettings.notif, maintenanceMode: origSettings.maintenanceMode });
  }

  console.log('   OK: Single-message channel reuse, GB formatting, getGlobalBuildStats, maintenance guard, and 2-role DB invariants passed.');

  console.log('5. Verifying cleanup, default maxPerWorker=10, and strict Owner RBAC...');
  assert.ok(!fs.existsSync(path.join(__dirname, '../lib/features.js')), 'lib/features.js must be removed');
  assert.ok(!fs.existsSync(path.join(__dirname, '../lib/v4.js')), 'lib/v4.js must be removed');
  const tzuyaSrc = fs.readFileSync(path.join(__dirname, '../tzuya.js'), 'utf8');
  assert.ok(!tzuyaSrc.includes('./lib/features'), 'tzuya.js must not import lib/features');
  assert.ok(!tzuyaSrc.includes('./lib/v4'), 'tzuya.js must not import lib/v4');
  assert.ok(!tzuyaSrc.includes('msg_menu') && !tzuyaSrc.includes('v4_group_menu'), 'Owner menu must not show Broadcast or Grup Moderasi');
  assert.ok(!tzuyaSrc.includes("['Antrian Build'"), '/start summary table must not show Antrian Build row');
  const menuKbMatch = tzuyaSrc.match(/function menuKeyboard\([\s\S]*?\n\}/);
  assert.ok(menuKbMatch && !menuKbMatch[0].includes('ff_queue'), '/start menuKeyboard must not include Antrian Build button');

  assert.ok(!tzuyaSrc.includes('/dl/'), 'tzuya.js must not expose /dl/ URL download proxy');
  assert.ok(!tzuyaSrc.includes('setdlurl'), 'tzuya.js must not reference /setdlurl');

  const cfg = require('../config');
  assert.strictEqual(cfg.build.maxPerWorker, 10, 'config.build.maxPerWorker must default to 10');

  const flutterforgeMod = require('../lib/flutterforge');
  const actionHandlers = [];
  const commandHandlers = new Map();
  const mockBot = {
    telegram: { sendDocument: async () => {} },
    action: (pattern, fn) => actionHandlers.push({ pattern, fn }),
    command: (cmd, fn) => commandHandlers.set(cmd, fn),
    on: () => {}
  };
  const cardCalls = [];
  const alertAnswers = [];
  flutterforgeMod.register({
    bot: mockBot,
    rgbCallback: (label, data) => ({ text: label, callback_data: data }),
    isOwner: (id) => String(id) === '8809271296',
    safeAnswer: async (_ctx, text, showAlert) => alertAnswers.push({ text, showAlert }),
    renderCard: async (_ctx, html) => { cardCalls.push(html); return { message_id: 901 }; },
    backToMenuKeyboard: () => ({}),
    ownerMenuKeyboard: () => ({}),
    getDisplayUsername: (ctx) => `@${ctx.from?.username || 'user'}`
  });

  assert.ok(!commandHandlers.has('setdlurl'), 'Command /setdlurl must be removed');
  const nonOwnerCtx = (text = '') => ({
    from: { id: 123456, username: 'regular_user' },
    chat: { id: 123456, type: 'private' },
    message: { text, message_id: 10 },
    deleteMessage: async () => {}
  });
  for (const ownerCmd of ['setgithub', 'addworker', 'delworker', 'setconcurrency', 'setuprepo', 'workers', 'listusers', 'setchannel', 'maintenance']) {
    const fn = commandHandlers.get(ownerCmd);
    assert.ok(typeof fn === 'function', `Command /${ownerCmd} must be registered`);
    cardCalls.length = 0;
    await fn(nonOwnerCtx(`/${ownerCmd} fake_arg`));
    assert.ok(cardCalls.some((h) => /AKSES DITOLAK/i.test(h)), `Non-owner /${ownerCmd} must be rejected`);
  }

  for (const userCmd of ['infra', 'status', 'tools', 'inspect', 'profile']) {
    const fn = commandHandlers.get(userCmd);
    assert.ok(typeof fn === 'function', `Command /${userCmd} must be registered`);
    cardCalls.length = 0;
    await fn({ ...nonOwnerCtx(`/${userCmd}`), telegram: { getMe: async () => ({ username: 'bot' }) } });
    assert.ok(cardCalls.length > 0 && !cardCalls.some((h) => /\bundefined\b/.test(h)), `Command /${userCmd} must render cleanly without undefined`);
  }

  for (const cbData of ['ff_gh_menu', 'ff_gh_prompt', 'ff_gh_add', 'ff_gh_sync', 'ff_gh_del_1', 'ff_notif_menu', 'ff_ch_prompt', 'ff_nt_queued', 'ff_user_list_1', 'ff_maint_toggle']) {
    const matched = actionHandlers.find((h) => (typeof h.pattern === 'string' ? h.pattern === cbData : h.pattern.test(cbData)));
    assert.ok(matched, `Action handler for ${cbData} must exist`);
    alertAnswers.length = 0;
    const match = matched.pattern instanceof RegExp ? cbData.match(matched.pattern) : undefined;
    await matched.fn({ from: { id: 123456 }, chat: { id: 123456 }, match });
    assert.ok(alertAnswers.some((a) => /khusus owner/i.test(a.text || '') && a.showAlert === true), `Non-owner callback ${cbData} must show owner-only alert`);
  }
  console.log('   OK: Cleanup, config defaults, Tools/Infra commands, and Owner RBAC checks passed.');

  console.log('6. Verifying high-concurrency dispatch, repo lock, and idle GitHub repo auto-delete...');
  const origFetch = global.fetch;
  try {
    // 6a: Verify github.deleteRepo behavior on 204, 404, 403
    global.fetch = async () => ({ status: 204, ok: true, text: async () => '' });
    assert.deepStrictEqual(await github.deleteRepo('u', 'r', 'tok'), { deleted: true });

    global.fetch = async () => ({ status: 404, ok: false, text: async () => '{}' });
    assert.deepStrictEqual(await github.deleteRepo('u', 'r', 'tok'), { deleted: true, alreadyGone: true });

    global.fetch = async () => ({ status: 403, ok: false, text: async () => '{"message":"Must have admin rights"}' });
    assert.deepStrictEqual(await github.deleteRepo('u', 'r', 'tok'), { deleted: false, reason: 'missing_delete_repo_scope' });
  } finally {
    global.fetch = origFetch;
  }

  // 6b: Verify >2 simultaneous builds run concurrently and trigger idle repo cleanup when done
  const buildsPath = path.join(__dirname, '../database/builds.json');
  const limitPath = path.join(__dirname, '../database/limit.json');
  const origBuildsRaw = fs.existsSync(buildsPath) ? fs.readFileSync(buildsPath, 'utf8') : null;
  const origLimitRaw = fs.existsSync(limitPath) ? fs.readFileSync(limitPath, 'utf8') : null;
  const origGithubFns = {
    ensureBuildRepo: github.ensureBuildRepo,
    pushDirectoryToBranch: github.pushDirectoryToBranch,
    dispatchBuildWorkflow: github.dispatchBuildWorkflow,
    findWorkflowRun: github.findWorkflowRun,
    getRunAndJobs: github.getRunAndJobs,
    downloadArtifactOutputs: github.downloadArtifactOutputs,
    deleteBranch: github.deleteBranch,
    deleteRepo: github.deleteRepo
  };
  const origSettings2 = db.getSettings();

  let peakConcurrent = 0;
  let activeSimulated = 0;
  let ensureRepoCalls = 0;
  let deleteRepoCalls = 0;
  let addedTestWorker = null;

  try {
    rich.send = async () => ({ message_id: 888 });
    rich.edit = async () => true;
    rich.del = async () => true;

    addedTestWorker = db.addGithubWorker({
      token: 'ghp_testtoken123',
      login: 'mockworker',
      repo: 'flutterforge-builds',
      replacePrimary: false
    });
    db.updateWorkerMeta(addedTestWorker.id, { healthy: true });
    db.updateSettings({ maxPerWorker: 5 });

    github.ensureBuildRepo = async () => {
      ensureRepoCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { owner: 'mockworker', repo: 'flutterforge-builds', defaultBranch: 'main', created: ensureRepoCalls === 1 };
    };
    github.pushDirectoryToBranch = async () => {};
    github.dispatchBuildWorkflow = async () => {
      activeSimulated += 1;
      peakConcurrent = Math.max(peakConcurrent, activeSimulated);
    };
    github.findWorkflowRun = async () => ({ id: Math.floor(Math.random() * 100000) });
    github.getRunAndJobs = async () => ({
      run: { status: 'completed', conclusion: 'success' },
      job: { id: 1, steps: [] }
    });
    github.downloadArtifactOutputs = async (_o, _r, _id, jobId, outDir) => {
      fs.mkdirSync(outDir, { recursive: true });
      const apkFile = path.join(outDir, `${jobId}-release.apk`);
      fs.writeFileSync(apkFile, Buffer.from('APK_OK'));
      activeSimulated = Math.max(0, activeSimulated - 1);
      return [{ file: apkFile, name: `${jobId}-release.apk`, size: 6 }];
    };
    github.deleteBranch = async () => {};
    let deliveredCount = 0;
    github.deleteRepo = async () => {
      assert.strictEqual(deliveredCount, 4, 'Repo auto-delete must NOT run until all builds finish delivering to users');
      deleteRepoCalls += 1;
      return { deleted: true };
    };

    const builderCon = builderMod.createBuilder({
      telegram: {
        sendDocument: async () => {
          await new Promise((r) => setTimeout(r, 80));
          deliveredCount += 1;
        }
      },
      rgbCallback: (label, data) => ({ text: label, callback_data: data }),
      isOwner: (id) => String(id) === '8809271296'
    });

    const sampleDart = Buffer.from("import 'package:flutter/material.dart';\nvoid main() => runApp(const SizedBox());");
    await Promise.all([1, 2, 3, 4].map((n) => builderCon.enqueueBuild({
      userId: `700${n}`,
      username: `@user${n}`,
      chatId: 7000 + n,
      mode: 'release',
      fileBuffer: sampleDart,
      fileName: `app_${n}.dart`
    })));

    // Wait briefly for simulated runs + delivery + idle deleteRepo lock to settle
    const waitDeadline = Date.now() + 25000;
    while (Date.now() < waitDeadline) {
      const snap = builderCon.getQueueSnapshot();
      if (snap.running.length === 0 && snap.waiting.length === 0 && deleteRepoCalls >= 1) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.ok(peakConcurrent > 2, `Expected >2 concurrent builds, got ${peakConcurrent}`);
    assert.strictEqual(deliveredCount, 4, 'All 4 builds must deliver APK to users');
    assert.ok(deleteRepoCalls >= 1, `Expected idle repo auto-delete call, got ${deleteRepoCalls}`);
    console.log(`   OK: Parallel builds peaked at ${peakConcurrent} (>2), all 4 delivered before idle repo cleanup (${deleteRepoCalls}x).`);
  } finally {
    Object.assign(github, origGithubFns);
    rich.send = origSend;
    rich.edit = origEdit;
    if (addedTestWorker?.id) db.removeGithubWorker(addedTestWorker.id);
    if (origBuildsRaw !== null) fs.writeFileSync(buildsPath, origBuildsRaw);
    if (origLimitRaw !== null) fs.writeFileSync(limitPath, origLimitRaw);
    db.updateSettings({ maxPerWorker: origSettings2.maxPerWorker });
  }

  console.log('ALL TESTS PASSED!');
}

Promise.resolve()
  .then(runTests)
  .finally(() => {
    for (const d of tmpCleanup) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
    }
  })
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
