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
  assert.ok(github.WORKFLOW_YAML.includes('uses: actions/cache@v4') && github.WORKFLOW_YAML.includes('~/.gradle/caches'), 'WORKFLOW_YAML must cache ~/.gradle/caches via actions/cache@v4');
  assert.ok(!github.WORKFLOW_YAML.includes('Run Flutter Analyze'), 'WORKFLOW_YAML must not run blocking Flutter Analyze step');
  assert.ok(github.WORKFLOW_YAML.includes('*arm64-v8a*.apk'), 'WORKFLOW_YAML split-apk collect step must pick strictly 1 primary APK');
  assert.ok(github.WORKFLOW_YAML.includes('--target-platform android-arm64'), 'WORKFLOW_YAML must default APK builds to arm64 for fast build & direct Telegram delivery');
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
  assert.ok(fs.readFileSync(path.join(simProj, 'android/gradle.properties'), 'utf8').includes('org.gradle.caching=true'), 'PY_ANDROID_ALIGN must enable Gradle caching');
  assert.ok(fs.readFileSync(path.join(simProj, 'android/app/src/main/AndroidManifest.xml'), 'utf8').includes('android.permission.INTERNET'), 'PY_ANDROID_ALIGN must ensure INTERNET permission');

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

  console.log('4. Testing builder formatting, single-app ZIP name matching, anti-spam channel card, and role invariants...');
  assert.strictEqual(builderMod.formatBytes(1.5 * 1024 * 1024 * 1024), '1.50 GB');
  assert.strictEqual(builderMod.buildMatchedOutputFilename('TokoOnline_v2.zip', 'app-release.apk', 'release'), 'TokoOnline_v2.apk');
  assert.strictEqual(builderMod.buildMatchedOutputFilename('MyStore.zip', 'app-release.aab', 'aab'), 'MyStore.aab');
  assert.strictEqual(builderMod.buildMatchedOutputFilename('MyWeb.zip', 'flutter-web-build.zip', 'web'), 'MyWeb.zip');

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
      isOwner: (id) => String(id) === '8809271296',
      disableRecovery: true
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

  for (const userCmd of ['infra', 'status', 'tools', 'inspect']) {
    const fn = commandHandlers.get(userCmd);
    assert.ok(typeof fn === 'function', `Command /${userCmd} must be registered`);
    cardCalls.length = 0;
    await fn({ ...nonOwnerCtx(`/${userCmd}`), telegram: { getMe: async () => ({ username: 'bot' }) } });
    assert.ok(cardCalls.length > 0 && !cardCalls.some((h) => /\bundefined\b/.test(h)), `Command /${userCmd} must render cleanly without undefined`);
  }
  assert.ok(!commandHandlers.has('profile') && !commandHandlers.has('history'), 'Commands /profile and /history must be removed');
  assert.ok(!tzuyaSrc.includes('Channel Owner') && !tzuyaSrc.includes('toBoldSans'), 'Channel Owner button & oversized toBoldSans text must be removed');
  assert.ok(!actionHandlers.some((h) => h.pattern === 'ff_profile' || h.pattern === 'ff_history'), 'ff_profile and ff_history callbacks must be removed');
  assert.ok(actionHandlers.some((h) => h.pattern === 'ff_opt_universal'), 'ff_opt_universal toggle must be registered');

  for (const cbData of ['ff_gh_menu', 'ff_gh_prompt', 'ff_gh_add', 'ff_gh_sync', 'ff_gh_del_1', 'ff_notif_menu', 'ff_ch_prompt', 'ff_nt_queued', 'ff_user_list_1', 'ff_maint_toggle']) {
    const matched = actionHandlers.find((h) => (typeof h.pattern === 'string' ? h.pattern === cbData : h.pattern.test(cbData)));
    assert.ok(matched, `Action handler for ${cbData} must exist`);
    alertAnswers.length = 0;
    const match = matched.pattern instanceof RegExp ? cbData.match(matched.pattern) : undefined;
    await matched.fn({ from: { id: 123456 }, chat: { id: 123456 }, match });
    assert.ok(alertAnswers.some((a) => /khusus owner/i.test(a.text || '') && a.showAlert === true), `Non-owner callback ${cbData} must show owner-only alert`);
  }
  console.log('   OK: Cleanup, config defaults, removed profile/history/channel-owner, and Owner RBAC checks passed.');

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
  const origDel = rich.del;

  try {
    rich.send = async () => ({ message_id: 888 });
    rich.edit = async () => true;
    rich.del = async () => true;

    addedTestWorker = db.addGithubWorker({
      token: 'ghp_testtoken123',
      login: 'mockworker',
      replacePrimary: false
    });
    const addedTestWorker2 = db.addGithubWorker({
      token: 'ghp_testtoken456',
      login: 'mockworker2',
      replacePrimary: false
    });
    assert.strictEqual(addedTestWorker.repo, 'WORK-1', 'Default repo name for worker #1 must be WORK-1');
    assert.strictEqual(addedTestWorker2.repo, 'WORK-2', 'Default repo name for worker #2 must be WORK-2');
    db.removeGithubWorker(addedTestWorker2.id);
    db.updateWorkerMeta(addedTestWorker.id, { healthy: true });
    db.updateSettings({ maxPerWorker: 5 });

    github.ensureBuildRepo = async () => {
      ensureRepoCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { owner: 'mockworker', repo: 'WORK-1', defaultBranch: 'main', created: ensureRepoCalls === 1 };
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
    const deliveredNames = [];
    github.deleteRepo = async () => {
      assert.strictEqual(deliveredCount, 4, 'Repo auto-delete must NOT run until all builds finish delivering to users');
      deleteRepoCalls += 1;
      return { deleted: true };
    };

    const builderCon = builderMod.createBuilder({
      telegram: {
        sendDocument: async (_chatId, doc) => {
          await new Promise((r) => setTimeout(r, 80));
          deliveredNames.push(doc?.filename || '');
          deliveredCount += 1;
        }
      },
      rgbCallback: (label, data) => ({ text: label, callback_data: data }),
      isOwner: (id) => String(id) === '8809271296',
      disableRecovery: true
    });

    const sampleZipCon = new AdmZip();
    sampleZipCon.addFile('pubspec.yaml', Buffer.from('name: generic_internal\nversion: 1.0.0\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\ndependencies:\n  flutter:\n    sdk: flutter\n'));
    sampleZipCon.addFile('lib/main.dart', Buffer.from("import 'package:flutter/material.dart';\nvoid main() => runApp(const SizedBox());"));
    const sampleZipBuf = sampleZipCon.toBuffer();

    await Promise.all([1, 2, 3, 4].map((n) => builderCon.enqueueBuild({
      userId: `700${n}`,
      username: `@user${n}`,
      chatId: 7000 + n,
      mode: n === 4 ? 'split-apk' : 'release',
      fileBuffer: sampleZipBuf,
      fileName: `TokoKu_${n}.zip`
    })));

    // Wait briefly for simulated runs + delivery + idle deleteRepo lock to settle
    const waitDeadline = Date.now() + 25000;
    while (Date.now() < waitDeadline) {
      const snap = builderCon.getQueueSnapshot();
      if (snap.running.length === 0 && snap.waiting.length === 0 && deleteRepoCalls >= 1) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.ok(peakConcurrent > 2, `Expected >2 concurrent builds, got ${peakConcurrent}`);
    assert.strictEqual(deliveredCount, 4, 'Strictly 1 APK per build (4 total across release & split-apk) must be delivered');
    for (const n of [1, 2, 3, 4]) {
      assert.ok(deliveredNames.includes(`TokoKu_${n}.apk`), `Delivered filename must match uploaded ZIP (TokoKu_${n}.apk), got ${deliveredNames.join(', ')}`);
    }
    assert.ok(deleteRepoCalls >= 1, `Expected idle repo auto-delete call, got ${deleteRepoCalls}`);
    console.log(`   OK: Parallel builds peaked at ${peakConcurrent} (>2), strictly 1 ZIP-matched APK each (${deliveredNames.join(', ')}), cleanup (${deleteRepoCalls}x).`);
  } finally {
    Object.assign(github, origGithubFns);
    rich.send = origSend;
    rich.edit = origEdit;
    rich.del = origDel;
    if (addedTestWorker?.id) db.removeGithubWorker(addedTestWorker.id);
    if (origBuildsRaw !== null) fs.writeFileSync(buildsPath, origBuildsRaw);
    if (origLimitRaw !== null) fs.writeFileSync(limitPath, origLimitRaw);
    db.updateSettings({ maxPerWorker: origSettings2.maxPerWorker });
  }

  console.log('7. Testing ZIP patchers, Web2APK, Get Website, Emoji/Icon Inspector, & rich.replace anti-spam...');
  const toolTmpDir = makeTmp('ff-tools-');
  const sampleZip = new AdmZip();
  sampleZip.addFile('pubspec.yaml', Buffer.from('name: demo_old\nversion: 1.0.0\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\ndependencies:\n  flutter:\n    sdk: flutter\n  cupertino_icons: ^1.0.8\nflutter:\n  uses-material-design: true\n'));
  sampleZip.addFile('lib/main.dart', Buffer.from("import 'package:flutter/material.dart';\nimport 'package:demo_old/home.dart';\nvoid main() => runApp(MaterialApp(title: 'OldApp', theme: ThemeData(seedColor: const Color(0xFF112233))));\nconst apiUrl = 'https://old.example.com/api';\nconst emoji = '🚀';\nconst ico = Icons.home;\n"));
  sampleZip.addFile('lib/home.dart', Buffer.from('class Home {}'));
  sampleZip.addFile('android/app/src/main/AndroidManifest.xml', Buffer.from('<manifest package="com.old.demo"><application android:label="OldApp"></application></manifest>'));
  sampleZip.addFile('android/app/src/main/kotlin/com/old/demo/MainActivity.kt', Buffer.from('package com.old.demo\n\nimport io.flutter.embedding.android.FlutterActivity\nclass MainActivity: FlutterActivity()\n'));
  sampleZip.addFile('android/app/build.gradle', Buffer.from('android {\n  namespace "com.old.demo"\n  defaultConfig {\n    applicationId "com.old.demo"\n  }\n}\n'));
  sampleZip.addFile('android/app/src/main/res/values/colors.xml', Buffer.from('<resources><color name="ic_launcher_background">#112233</color></resources>'));
  sampleZip.addFile('web/index.html', Buffer.from('<html><head><title>OldApp</title></head><body></body></html>'));
  sampleZip.addFile('web/manifest.json', Buffer.from(JSON.stringify({ name: 'OldApp', short_name: 'OldApp', theme_color: '#112233' })));
  sampleZip.addFile('android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png', Buffer.from('PNG_FAKE_ICON_BYTES_12345678901234567890'));
  const sampleZipPath = path.join(toolTmpDir, 'sample.zip');
  sampleZip.writeZip(sampleZipPath);

  const outAppNameZip = path.join(toolTmpDir, 'appname.zip');
  const nameRes = normalizer.patchZipAppName(sampleZipPath, outAppNameZip, 'LunaMusic');
  assert.strictEqual(nameRes.newName, 'LunaMusic');
  assert.ok(nameRes.changes >= 3);
  assert.ok(new AdmZip(outAppNameZip).readAsText('android/app/src/main/AndroidManifest.xml').includes('android:label="LunaMusic"'));

  const outPkgZip = path.join(toolTmpDir, 'pkg.zip');
  const pkgRes = normalizer.patchZipPackageId(sampleZipPath, outPkgZip, 'com.lunar.musicapp');
  assert.strictEqual(pkgRes.packageId, 'com.lunar.musicapp');
  assert.strictEqual(pkgRes.dartPkgName, 'musicapp');
  const pkgZipObj = new AdmZip(outPkgZip);
  assert.ok(pkgZipObj.readAsText('android/app/build.gradle').includes('applicationId "com.lunar.musicapp"'));
  assert.ok(pkgZipObj.readAsText('lib/main.dart').includes('package:musicapp/home.dart'));
  assert.ok(!pkgZipObj.getEntry('android/app/src/main/kotlin/com/old/demo/MainActivity.kt'), 'Old MainActivity.kt path must be removed');
  assert.ok(pkgZipObj.readAsText('android/app/src/main/kotlin/com/lunar/musicapp/MainActivity.kt').includes('package com.lunar.musicapp'), 'New MainActivity.kt package path & header must match');

  const outDomainZip = path.join(toolTmpDir, 'domain.zip');
  const domRes = normalizer.patchZipDomain(sampleZipPath, outDomainZip, 'old.example.com', 'new.lunar.dev');
  assert.ok(domRes.changes >= 1);
  assert.ok(new AdmZip(outDomainZip).readAsText('lib/main.dart').includes('https://new.lunar.dev/api'));

  const outColorZip = path.join(toolTmpDir, 'color.zip');
  const colRes = normalizer.patchZipThemeColor(sampleZipPath, outColorZip, '#10B981');
  assert.strictEqual(colRes.hexColor, '#10B981');
  assert.ok(new AdmZip(outColorZip).readAsText('android/app/src/main/res/values/colors.xml').includes('#10B981'));
  assert.ok(new AdmZip(outColorZip).readAsText('lib/main.dart').includes('0xFF10B981'));

  const outIconZip = path.join(toolTmpDir, 'icon.zip');
  const realJpgIcon = execFileSync('convert', ['-size', '32x32', 'xc:#2563EB', 'jpg:-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const icoRes = normalizer.patchZipIcon(sampleZipPath, outIconZip, realJpgIcon);
  assert.strictEqual(icoRes.written, 7);
  const convertedPng = new AdmZip(outIconZip).readFile('android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png');
  assert.strictEqual(convertedPng.slice(0, 4).toString('hex'), '89504e47', 'JPEG icon must be converted to real PNG bytes');

  const emojiRep = normalizer.inspectEmojiAndIcons(sampleZipPath, 'sample.zip');
  assert.strictEqual(emojiRep.appName, 'demo_old');
  assert.ok(emojiRep.emojiCount >= 1 && emojiRep.materialIconsUsed >= 1 && emojiRep.iconCount >= 1);

  assert.throws(() => normalizer.assertSafePublicHttpUrl('http://127.0.0.1:3000'), /privat|lokal/i);
  const w2a = normalizer.generateWebToApkWorkspace({ url: 'https://example.org/app', appName: 'Example App' });
  tmpCleanup.push(w2a.workDir);
  assert.ok(fs.readFileSync(path.join(w2a.projectDir, 'pubspec.yaml'), 'utf8').includes('webview_flutter:'));
  assert.ok(fs.readFileSync(path.join(w2a.projectDir, 'lib/main.dart'), 'utf8').includes('https://example.org/app'));

  // Mock fetch for fetchWebsiteSourceArchive
  const origFetch2 = global.fetch;
  let webArchiveDir = null;
  try {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => '<html><head><title>Lunar Site</title><link rel="stylesheet" href="/style.css"></head><body><script src="/app.js"></script></body></html>'
    });
    const webArch = await normalizer.fetchWebsiteSourceArchive('https://example.org');
    webArchiveDir = webArch.workDir;
    assert.ok(fs.existsSync(webArch.zipPath));
    assert.strictEqual(webArch.pageTitle, 'Lunar Site');
    assert.strictEqual(webArch.assetCount, 2);
  } finally {
    global.fetch = origFetch2;
    if (webArchiveDir) tmpCleanup.push(webArchiveDir);
  }

  // Verify rich.replace deletes old message before sending replacement, and preserves <blockquote expandable>
  const richCalls = [];
  rich.init({
    deleteMessage: async (c, m) => { richCalls.push({ op: 'del', c, m }); return true; },
    sendMessage: async (c, text, extra) => { richCalls.push({ op: 'send', c, text, extra }); return { message_id: 999 }; },
    editMessageText: async () => true
  });
  await rich.replace(555, 111, { tg: '<blockquote expandable>Expand me</blockquote>' });
  assert.strictEqual(richCalls[0].op, 'del');
  assert.strictEqual(richCalls[0].m, 111);
  assert.strictEqual(richCalls[1].op, 'send');
  assert.ok(richCalls[1].text.includes('<blockquote expandable>'));

  // Verify Screenshot 10-14 callbacks & commands (/lapor, /web2apk, ff_tool_*, /start expandable quote, document delete guard)
  assert.ok(tzuyaSrc.includes('<blockquote expandable>'), '/start menu must render native expandable blockquote');
  assert.ok(tzuyaSrc.includes('cbHasDoc'), 'deletePreviousMenuMsg must preserve delivered document messages');
  assert.ok(commandHandlers.has('lapor') && commandHandlers.has('report') && commandHandlers.has('web2apk'), 'Commands /lapor, /report, and /web2apk must be registered');
  for (const newCb of ['ff_web2apk', 'ff_report', 'ff_report_cancel', 'ff_tool_color', 'ff_tool_domain', 'ff_tool_icon', 'ff_tool_appname', 'ff_tool_rename', 'ff_tool_getweb', 'ff_tool_checkicon']) {
    assert.ok(actionHandlers.some((h) => (typeof h.pattern === 'string' ? h.pattern === newCb : h.pattern.test(newCb))), `Action ${newCb} must be registered`);
  }
  console.log('   OK: ZIP patchers (MainActivity + JPEG->PNG), Web2APK, Get Website, Emoji/Icon Inspector, rich.replace, and screenshot flows passed.');

  console.log('8. Verifying zero-restart crash recovery (re-attaching active GitHub build without restarting)...');
  const activeJobsFile = path.join(__dirname, '../database/active_jobs.json');
  const origActiveRaw = fs.existsSync(activeJobsFile) ? fs.readFileSync(activeJobsFile, 'utf8') : null;
  const origBuildsRaw8 = fs.existsSync(buildsPath) ? fs.readFileSync(buildsPath, 'utf8') : null;
  const origGithubFns8 = {
    pushDirectoryToBranch: github.pushDirectoryToBranch,
    dispatchBuildWorkflow: github.dispatchBuildWorkflow,
    getRunAndJobs: github.getRunAndJobs,
    downloadArtifactOutputs: github.downloadArtifactOutputs,
    deleteBranch: github.deleteBranch,
    deleteRepo: github.deleteRepo
  };
  let recWorker = null;
  try {
    rich.send = async () => ({ message_id: 950 });
    rich.edit = async () => true;
    rich.del = async () => true;

    recWorker = db.addGithubWorker({ token: 'ghp_recoverytoken999', login: 'recworker', replacePrimary: false });
    db.updateWorkerMeta(recWorker.id, { healthy: true });

    let rePushed = false;
    let reDispatched = false;
    let recoveredDelivered = false;
    let recoveredDeletedRepo = '';

    github.pushDirectoryToBranch = async () => { rePushed = true; };
    github.dispatchBuildWorkflow = async () => { reDispatched = true; };
    github.getRunAndJobs = async () => ({
      run: { id: 987654, status: 'completed', conclusion: 'success' },
      job: { id: 222, steps: [] }
    });
    github.downloadArtifactOutputs = async (_o, _r, _id, jobId, outDir) => {
      fs.mkdirSync(outDir, { recursive: true });
      const apkFile = path.join(outDir, `${jobId}-release.apk`);
      fs.writeFileSync(apkFile, Buffer.from('RECOVERED_APK'));
      return [{ file: apkFile, name: `${jobId}-release.apk`, size: 13 }];
    };
    github.deleteBranch = async () => {};
    github.deleteRepo = async (_o, repo) => {
      recoveredDeletedRepo = repo;
      return { deleted: true };
    };

    db.saveActiveJob({
      id: 'FFRECV01',
      userId: '8809271296',
      username: '@snowypai',
      roleKey: 'owner',
      roleLabel: '👑 Owner',
      ownerFlag: true,
      userChatId: 8809271296,
      userMsgId: 951,
      workerId: recWorker.id,
      repoOwner: 'recworker',
      repoName: 'WORK-1',
      runId: 987654,
      mode: 'release',
      appName: 'resumed_app',
      queuedAt: Date.now() - 10000,
      startedAt: Date.now() - 8000,
      status: 'running'
    });

    const recBuilder = builderMod.createBuilder({
      telegram: {
        sendDocument: async () => { recoveredDelivered = true; }
      },
      rgbCallback: (label, data) => ({ text: label, callback_data: data }),
      isOwner: (id) => String(id) === '8809271296',
      disableRecovery: true
    });

    const recRes = await recBuilder.recoverInterruptedBuilds();
    assert.strictEqual(recRes.recovered, 1, 'recoverInterruptedBuilds must recover 1 active job');

    const deadline8 = Date.now() + 15000;
    while (Date.now() < deadline8) {
      if (recoveredDelivered && db.getActiveJobs().length === 0 && recoveredDeletedRepo) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.strictEqual(rePushed, false, 'Crash recovery must NOT re-push branch when runId exists');
    assert.strictEqual(reDispatched, false, 'Crash recovery must NOT re-dispatch workflow when runId exists');
    assert.strictEqual(recoveredDelivered, true, 'Recovered build must deliver APK');
    assert.strictEqual(db.getActiveJobs().length, 0, 'Active jobs store must be cleared after completion');
    assert.strictEqual(recoveredDeletedRepo, 'WORK-1', 'Recovered idle repo WORK-1 must be deleted after delivery');
    console.log('   OK: Crash recovery re-attached runId seamlessly, delivered APK, and cleaned up WORK-1.');
  } finally {
    Object.assign(github, origGithubFns8);
    rich.send = origSend;
    rich.edit = origEdit;
    rich.del = origDel;
    if (recWorker?.id) db.removeGithubWorker(recWorker.id);
    if (origActiveRaw !== null) fs.writeFileSync(activeJobsFile, origActiveRaw);
    else try { fs.rmSync(activeJobsFile, { force: true }); } catch (_) {}
    if (origBuildsRaw8 !== null) fs.writeFileSync(buildsPath, origBuildsRaw8);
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
