'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { execFile } = require('child_process');
const { promisify } = require('util');
const AdmZip = require('adm-zip');
const config = require('../config');
const db = require('./db');

const execFileAsync = promisify(execFile);
const API_BASE = 'https://api.github.com';
const WORKFLOW_PATH = '.github/workflows/flutterforge-build.yml';
const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);

class GitHubError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

function b64(str) {
  return Buffer.from(str, 'utf8').toString('base64');
}

const PY_FETCH_REMOTE = String.raw`import http.cookiejar, os, re, shutil, subprocess, sys, tarfile, urllib.parse, urllib.request, zipfile

src_url = os.environ.get('SRC_URL', '').strip()
src_kind = os.environ.get('SRC_KIND', '').strip()
src_branch = os.environ.get('SRC_BRANCH', '').strip()
gh_token = os.environ.get('GH_TOKEN', '').strip()

if not src_url:
    sys.exit(0)

SKIP = {'.git', '.dart_tool', 'build', 'node_modules', '.idea', '.gradle', '__MACOSX'}
MAX_BYTES = 2 * 1024 * 1024 * 1024

for name in list(os.listdir('.')):
    if name in ('build-log.txt',):
        continue
    if os.path.isdir(name) and not os.path.islink(name):
        shutil.rmtree(name, ignore_errors=True)
    else:
        try:
            os.remove(name)
        except Exception:
            pass

stage_dir = '/tmp/ff_remote_stage'
clone_dir = '/tmp/ff_remote_clone'
archive_path = '/tmp/ff_remote_archive'
shutil.rmtree(stage_dir, ignore_errors=True)
shutil.rmtree(clone_dir, ignore_errors=True)
if os.path.exists(archive_path):
    os.remove(archive_path)
os.makedirs(stage_dir, exist_ok=True)

def stream_download(url, dest, extra_headers=None, is_gdrive=False):
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    hdrs = {'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) FlutterForge/5.0'}
    if extra_headers:
        hdrs.update(extra_headers)

    req = urllib.request.Request(url, headers=hdrs)
    resp = opener.open(req, timeout=120)
    ctype = str(resp.headers.get('Content-Type') or '').lower()

    if is_gdrive and 'text/html' in ctype:
        html = resp.read(1024 * 1024).decode('utf-8', errors='ignore')
        resp.close()
        m_act = re.search(r'<form[^>]+action="([^"]+)"', html)
        if m_act:
            action = m_act.group(1).replace('&amp;', '&')
            params = dict(re.findall(r'<input[^>]+type="hidden"[^>]+name="([^"]+)"[^>]+value="([^"]*)"', html))
            if not params:
                params = dict(re.findall(r'<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"', html))
            q = urllib.parse.urlencode(params)
            next_url = f"{action}{'&' if '?' in action else '?'}{q}" if q else action
            resp = opener.open(urllib.request.Request(next_url, headers=hdrs), timeout=300)
        else:
            m_conf = re.search(r'confirm=([0-9A-Za-z_-]+)', html)
            if m_conf:
                sep = '&' if '?' in url else '?'
                resp = opener.open(urllib.request.Request(f"{url}{sep}confirm={m_conf.group(1)}", headers=hdrs), timeout=300)
            else:
                raise RuntimeError('Google Drive membutuhkan izin publik (Anyone with the link).')

    total = 0
    with open(dest, 'wb') as out:
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BYTES:
                raise RuntimeError('Ukuran arsip sumber melebihi batas maksimal 2 GB.')
            out.write(chunk)
    resp.close()
    print(f'Downloaded remote archive: {total / (1024 * 1024):.2f} MB')

def safe_extract_zip(zpath, dest_dir):
    real_dest = os.path.realpath(dest_dir)
    with zipfile.ZipFile(zpath, 'r') as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            clean = info.filename.replace('\\', '/').lstrip('/')
            if not clean:
                continue
            segs = [s for s in clean.split('/') if s]
            if any(s in SKIP or s == '..' for s in segs):
                continue
            target = os.path.realpath(os.path.join(real_dest, clean))
            if not target.startswith(real_dest + os.sep):
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info, 'r') as s, open(target, 'wb') as d:
                shutil.copyfileobj(s, d, 1024 * 1024)

def safe_extract_tar(tpath, dest_dir):
    real_dest = os.path.realpath(dest_dir)
    with tarfile.open(tpath, 'r:*') as tf:
        for member in tf.getmembers():
            if not member.isfile():
                continue
            clean = member.name.replace('\\', '/').lstrip('./')
            if not clean:
                continue
            segs = [s for s in clean.split('/') if s]
            if any(s in SKIP or s == '..' for s in segs):
                continue
            target = os.path.realpath(os.path.join(real_dest, clean))
            if not target.startswith(real_dest + os.sep):
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            f = tf.extractfile(member)
            if f:
                with f, open(target, 'wb') as d:
                    shutil.copyfileobj(f, d, 1024 * 1024)

if src_kind == 'git':
    cmd = ['git', 'clone', '--depth', '1']
    if src_branch:
        cmd += ['-b', src_branch]
    cmd += [src_url, clone_dir]
    subprocess.run(cmd, check=True)
    for item in os.listdir(clone_dir):
        if item in SKIP:
            continue
        s = os.path.join(clone_dir, item)
        d = os.path.join(stage_dir, item)
        if os.path.isdir(s):
            shutil.copytree(s, d, ignore=shutil.ignore_patterns(*SKIP))
        else:
            shutil.copy2(s, d)
elif src_kind == 'gh_asset':
    stream_download(src_url, archive_path, {'Authorization': f'Bearer {gh_token}', 'Accept': 'application/octet-stream'})
    safe_extract_zip(archive_path, stage_dir)
else:
    stream_download(src_url, archive_path, is_gdrive=(src_kind == 'gdrive'))
    with open(archive_path, 'rb') as f:
        magic = f.read(4)
    if magic[:2] == b'PK':
        safe_extract_zip(archive_path, stage_dir)
    elif magic[:2] == b'\x1f\x8b' or src_url.lower().endswith(('.tar.gz', '.tgz')):
        safe_extract_tar(archive_path, stage_dir)
    elif '.dart' in src_url.lower():
        os.makedirs(os.path.join(stage_dir, 'lib'), exist_ok=True)
        shutil.copy2(archive_path, os.path.join(stage_dir, 'lib', 'main.dart'))
    else:
        raise RuntimeError('Format arsip URL tidak dikenali (gunakan repo .git atau file .zip/.tar.gz/.dart).')

# Select best Flutter root or auto-scaffold loose Dart project
candidates = []
for root, dirs, files in os.walk(stage_dir):
    dirs[:] = [d for d in dirs if d not in SKIP and not d.startswith('.')]
    depth = os.path.relpath(root, stage_dir).count(os.sep) if root != stage_dir else 0
    if depth > 5:
        dirs[:] = []
        continue
    if 'pubspec.yaml' in files:
        txt = open(os.path.join(root, 'pubspec.yaml'), encoding='utf-8', errors='ignore').read()
        has_flutter = bool(re.search(r'\bsdk:\s*flutter\b', txt))
        has_main = os.path.isfile(os.path.join(root, 'lib', 'main.dart'))
        has_lib = os.path.isdir(os.path.join(root, 'lib'))
        has_and = os.path.isdir(os.path.join(root, 'android'))
        score = (100 if has_flutter else 0) + (40 if has_main else 0) + (20 if has_lib else 0) + (10 if has_and else 0) - depth * 5
        candidates.append((score, -depth, root))

best_root = ''
if candidates:
    candidates.sort(reverse=True)
    best_root = candidates[0][2]
else:
    curr = stage_dir
    for _ in range(4):
        items = [x for x in os.listdir(curr) if not x.startswith('.') and x != '__MACOSX']
        if len(items) == 1 and os.path.isdir(os.path.join(curr, items[0])):
            curr = os.path.join(curr, items[0])
        else:
            break
    best_root = curr
    lib_dir = os.path.join(best_root, 'lib')
    os.makedirs(lib_dir, exist_ok=True)
    if not os.path.isfile(os.path.join(lib_dir, 'main.dart')):
        for fn in list(os.listdir(best_root)):
            fp = os.path.join(best_root, fn)
            if os.path.isfile(fp) and fn.endswith('.dart'):
                shutil.move(fp, os.path.join(lib_dir, fn))
    if not os.path.isfile(os.path.join(lib_dir, 'main.dart')):
        dart_files = []
        for r, _, fs in os.walk(lib_dir):
            for fn in fs:
                if fn.endswith('.dart'):
                    dart_files.append(os.path.join(r, fn))
        if dart_files:
            entry = next((p for p in dart_files if re.search(r'\b(?:Future<\s*void\s*>|void)\s+main\s*\(', open(p, encoding='utf-8', errors='ignore').read())), dart_files[0])
            rel_imp = os.path.relpath(entry, lib_dir).replace('\\', '/')
            with open(os.path.join(lib_dir, 'main.dart'), 'w', encoding='utf-8') as mf:
                mf.write(f"import '{rel_imp}' as entry;\n\nvoid main() => entry.main();\n")
    pkgs = set()
    for r, _, fs in os.walk(best_root):
        for fn in fs:
            if fn.endswith('.dart'):
                t = open(os.path.join(r, fn), encoding='utf-8', errors='ignore').read()
                for m in re.finditer(r"import\s+['\"]package:([a-zA-Z0-9_]+)/", t):
                    if m.group(1) not in ('flutter', 'flutter_test'):
                        pkgs.add(m.group(1))
    asset_dirs = [f"{d}/" for d in os.listdir(best_root) if os.path.isdir(os.path.join(best_root, d)) and d.lower() in ('assets', 'images', 'fonts', 'audio', 'lottie', 'icons', 'json')]
    dep_lines = '\n'.join(f'  {p}: any' for p in sorted(pkgs))
    asset_block = ('\n  assets:\n' + '\n'.join(f'    - {a}' for a in asset_dirs)) if asset_dirs else ''
    with open(os.path.join(best_root, 'pubspec.yaml'), 'w', encoding='utf-8') as pf:
        pf.write(f"name: flutterforge_app\ndescription: Built by FlutterForge Bot\npublish_to: 'none'\nversion: 1.0.0+1\n\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\n\ndependencies:\n  flutter:\n    sdk: flutter\n{dep_lines}\n\nflutter:\n  uses-material-design: true{asset_block}\n")

for item in os.listdir(best_root):
    if item in SKIP:
        continue
    shutil.move(os.path.join(best_root, item), os.path.join('.', item))

shutil.rmtree(stage_dir, ignore_errors=True)
shutil.rmtree(clone_dir, ignore_errors=True)
if os.path.exists(archive_path):
    os.remove(archive_path)
print('Prepared remote project root successfully.')
`;

const PY_PRE_PUBSPEC = String.raw`import os, re, shutil

if not os.path.isdir('lib'):
    os.makedirs('lib', exist_ok=True)
if not os.path.isfile('lib/main.dart'):
    for fn in list(os.listdir('.')):
        if os.path.isfile(fn) and fn.endswith('.dart'):
            shutil.move(fn, os.path.join('lib', fn))

if os.path.isfile('pubspec.yaml'):
    with open('pubspec.yaml', 'r', encoding='utf-8-sig', errors='ignore') as f:
        pub = f.read().replace('\r\n', '\n')
    new_pub = re.sub(r'^(\s*sdk:\s*[\x22\x27]?>=\s*[0-9]+\.[0-9]+\.[0-9]+\s+)<=?3\.[0-9]+\.[0-9]+([\x22\x27]?)', lambda m: m.group(1) + '<4.0.0' + m.group(2), pub, flags=re.M)
    new_pub = re.sub(r'^(\s*sdk:\s*[\x22\x27]?)\^2\.[0-9]+\.[0-9]+([\x22\x27]?)', lambda m: m.group(1) + '>=2.12.0 <4.0.0' + m.group(2), new_pub, flags=re.M)
    new_pub = re.sub(r'^(\s*sdk:\s*[\x22\x27]?)<3\.0\.0([\x22\x27]?)', lambda m: m.group(1) + '>=2.12.0 <4.0.0' + m.group(2), new_pub, flags=re.M)
    new_pub = re.sub(r'^(\s*flutter:\s*[\x22\x27]?>=\s*[0-9]+\.[0-9]+\.[0-9]+\s+)<=?3\.0\.0([\x22\x27]?)', lambda m: m.group(1) + '<5.0.0' + m.group(2), new_pub, flags=re.M)
    if new_pub != pub:
        with open('pubspec.yaml', 'w', encoding='utf-8') as f:
            f.write(new_pub)
        print('Normalized pubspec.yaml SDK constraint')

    in_assets = False
    for line in new_pub.splitlines():
        if re.match(r'^\s*assets:\s*$', line):
            in_assets = True
            continue
        if in_assets:
            if re.match(r'^\s*-\s+', line):
                entry = line.split('-', 1)[1].split('#', 1)[0].strip().strip('"').strip("'")
                if entry and not entry.startswith('packages/') and (entry.endswith('/') or '.' not in os.path.basename(entry)):
                    os.makedirs(entry, exist_ok=True)
            elif line.strip() and not line.strip().startswith('#'):
                in_assets = False
`;

const PY_PUB_RESCUE = String.raw`import os, re

p = 'pubspec.yaml'
if not os.path.isfile(p):
    raise SystemExit(0)

txt = open(p, encoding='utf-8', errors='ignore').read()
overrides = ['intl', 'collection', 'meta', 'characters', 'material_color_utilities', 'vector_math', 'http', 'path', 'clock', 'async', 'boolean_selector']
missing = [k for k in overrides if not re.search(rf'^\s*{k}:\s*any\b', txt, re.M)]
if missing:
    if re.search(r'^dependency_overrides:\s*$', txt, re.M):
        add_lines = '\n'.join(f'  {k}: any' for k in missing)
        txt = re.sub(r'^(dependency_overrides:\s*)$', lambda m: m.group(1) + '\n' + add_lines, txt, count=1, flags=re.M)
    else:
        add_lines = '\n'.join(f'  {k}: any' for k in missing)
        txt = txt.rstrip() + '\n\ndependency_overrides:\n' + add_lines + '\n'
    open(p, 'w', encoding='utf-8').write(txt)
    print('Applied SDK dependency_overrides rescue:', ', '.join(missing))
`;

const PY_ANDROID_ALIGN = String.raw`import os, re, shutil, subprocess

tpl_dir = '/tmp/ff_tpl/android'
proj_dir = 'android'

def read_text(p):
    try:
        with open(p, 'r', encoding='utf-8', errors='ignore') as f:
            return f.read()
    except Exception:
        return ''

def write_text(p, txt):
    with open(p, 'w', encoding='utf-8') as f:
        f.write(txt)

def backup_and_rebuild_android():
    app_id = ''
    orig_ns = ''
    min_sdk = ''
    use_desugar = False
    for p in ('android/app/build.gradle', 'android/app/build.gradle.kts'):
        txt = read_text(p)
        if txt:
            if not app_id:
                m = re.search(r'applicationId\s*(?:=|\s)\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', txt)
                if m:
                    app_id = m.group(1).strip()
            if not orig_ns:
                mn = re.search(r'\bnamespace\s*(?:=|\s)\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', txt)
                if mn:
                    orig_ns = mn.group(1).strip()
            m_min = re.search(r'minSdk(?:Version)?\s*(?:=|\(|\s)\s*(\d+)', txt)
            if m_min and int(m_min.group(1)) >= 21:
                min_sdk = m_min.group(1)
            if 'coreLibraryDesugaring' in txt:
                use_desugar = True
    if not app_id and os.path.isfile('android/app/src/main/AndroidManifest.xml'):
        m = re.search(r'package\s*=\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', read_text('android/app/src/main/AndroidManifest.xml'))
        if m:
            app_id = m.group(1).strip()
    ns_val = orig_ns or app_id

    if os.path.isdir('android/app/src'):
        shutil.rmtree('/tmp/ff_app_src_backup', ignore_errors=True)
        shutil.copytree('android/app/src', '/tmp/ff_app_src_backup')

    extra_files = []
    for root, _, files in os.walk('android'):
        for fn in files:
            if fn in ('google-services.json', 'key.properties') or fn.endswith(('.jks', '.keystore')):
                src = os.path.join(root, fn)
                dst = os.path.join('/tmp/ff_extras', os.path.relpath(src, 'android'))
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
                extra_files.append((dst, src))

    shutil.rmtree('android', ignore_errors=True)
    subprocess.run(['flutter', 'create', '--no-pub', '--platforms=android', '.'], check=True)

    if os.path.isdir('/tmp/ff_app_src_backup'):
        shutil.rmtree('android/app/src', ignore_errors=True)
        shutil.copytree('/tmp/ff_app_src_backup', 'android/app/src')
        shutil.rmtree('/tmp/ff_app_src_backup', ignore_errors=True)

    for dst, rel in extra_files:
        if os.path.isfile(dst):
            os.makedirs(os.path.dirname(rel), exist_ok=True)
            shutil.copy2(dst, rel)
    shutil.rmtree('/tmp/ff_extras', ignore_errors=True)

    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt:
            continue
        if app_id:
            txt = re.sub(r'(applicationId\s*(?:=|\s)\s*[\x22\x27])([^\x22\x27]+)([\x22\x27])', lambda m: m.group(1) + app_id + m.group(3), txt)
        if ns_val:
            txt = re.sub(r'(namespace\s*(?:=|\s)\s*[\x22\x27])([^\x22\x27]+)([\x22\x27])', lambda m: m.group(1) + ns_val + m.group(3), txt)
        if min_sdk:
            txt = re.sub(r'(minSdk(?:Version)?\s*(?:=|\s)\s*)(?:flutter\.minSdkVersion|\d+)', lambda m: m.group(1) + min_sdk, txt)
        if use_desugar and 'coreLibraryDesugaring' not in txt:
            if p.endswith('.kts'):
                if 'compileOptions {' in txt:
                    txt = txt.replace('compileOptions {', 'compileOptions {\n        isCoreLibraryDesugaringEnabled = true')
                elif 'android {' in txt:
                    txt = txt.replace('android {', 'android {\n    compileOptions {\n        isCoreLibraryDesugaringEnabled = true\n    }', 1)
                txt += '\ndependencies {\n    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")\n}\n'
            else:
                if 'compileOptions {' in txt:
                    txt = txt.replace('compileOptions {', 'compileOptions {\n        coreLibraryDesugaringEnabled true')
                elif 'android {' in txt:
                    txt = txt.replace('android {', 'android {\n    compileOptions {\n        coreLibraryDesugaringEnabled true\n    }', 1)
                txt += '\ndependencies {\n    coreLibraryDesugaring "com.android.tools:desugar_jdk_libs:2.1.4"\n}\n'
        write_text(p, txt)
    print('Rebuilt clean Android v2 scaffold cleanly')

app_gradle_old = read_text('android/app/build.gradle')
if 'flutter_tools/gradle/flutter.gradle' in app_gradle_old:
    print('Detected legacy imperative flutter.gradle -> upgrading to Android v2 scaffold...')
    backup_and_rebuild_android()

if os.path.isdir(tpl_dir) and os.path.isdir(proj_dir):
    tpl_wrap = read_text(os.path.join(tpl_dir, 'gradle/wrapper/gradle-wrapper.properties'))
    proj_wrap_path = os.path.join(proj_dir, 'gradle/wrapper/gradle-wrapper.properties')
    proj_wrap = read_text(proj_wrap_path)
    m_dist = re.search(r'^distributionUrl=(.+)$', tpl_wrap, re.M)
    if m_dist and proj_wrap:
        new_dist = 'distributionUrl=' + m_dist.group(1).strip()
        updated = re.sub(r'^distributionUrl=.*$', lambda _: new_dist, proj_wrap, flags=re.M)
        if updated != proj_wrap:
            write_text(proj_wrap_path, updated)
            print('Aligned gradle-wrapper.properties -> ' + m_dist.group(1).strip())

    tpl_settings = read_text(os.path.join(tpl_dir, 'settings.gradle.kts')) or read_text(os.path.join(tpl_dir, 'settings.gradle'))
    m_agp = re.search(r'com\.android\.application[\x22\x27\)\s]+version\s+[\x22\x27]([^\x22\x27]+)[\x22\x27]', tpl_settings)
    m_kt = re.search(r'org\.jetbrains\.kotlin\.android[\x22\x27\)\s]+version\s+[\x22\x27]([^\x22\x27]+)[\x22\x27]', tpl_settings)
    agp_ver = m_agp.group(1) if m_agp else ''
    kt_ver = m_kt.group(1) if m_kt else ''

    for fname in ('settings.gradle', 'settings.gradle.kts'):
        p = os.path.join(proj_dir, fname)
        txt = read_text(p)
        if not txt:
            continue
        new_txt = txt
        if agp_ver:
            new_txt = re.sub(
                r'(com\.android\.(?:application|library)[\x22\x27\)\s]+version\s+[\x22\x27])([^\x22\x27]+)([\x22\x27])',
                lambda m: m.group(1) + agp_ver + m.group(3),
                new_txt
            )
        if kt_ver:
            new_txt = re.sub(
                r'(org\.jetbrains\.kotlin\.android[\x22\x27\)\s]+version\s+[\x22\x27])([^\x22\x27]+)([\x22\x27])',
                lambda m: m.group(1) + kt_ver + m.group(3),
                new_txt
            )
        if new_txt != txt:
            write_text(p, new_txt)
            print('Aligned ' + p + ' (AGP=' + agp_ver + ')')

    for root_bg_name in ('build.gradle', 'build.gradle.kts'):
        root_bg_path = os.path.join(proj_dir, root_bg_name)
        root_bg = read_text(root_bg_path)
        if root_bg and agp_ver:
            new_bg = re.sub(
                r'(com\.android\.tools\.build:gradle:)([^\x22\x27\s\)]+)',
                lambda m: m.group(1) + agp_ver,
                root_bg
            )
            if kt_ver:
                new_bg = re.sub(
                    r'(ext\.kotlin_version\s*=\s*[\x22\x27])([^\x22\x27]+)([\x22\x27])',
                    lambda m: m.group(1) + kt_ver + m.group(3),
                    new_bg
                )
            if new_bg != root_bg:
                write_text(root_bg_path, new_bg)
                print('Aligned ' + root_bg_path + ' (AGP=' + agp_ver + ')')

    kp_path = os.path.join(proj_dir, 'key.properties')
    has_valid_kp = False
    if os.path.isfile(kp_path):
        kp_txt = read_text(kp_path)
        m_sf = re.search(r'^storeFile=(.+)$', kp_txt, re.M)
        if m_sf:
            sf_val = m_sf.group(1).strip()
            has_valid_kp = os.path.isfile(sf_val) or os.path.isfile(os.path.join(proj_dir, sf_val)) or os.path.isfile(os.path.join(proj_dir, 'app', sf_val))

    if not has_valid_kp:
        for ap in ('android/app/build.gradle', 'android/app/build.gradle.kts'):
            atxt = read_text(ap)
            if not atxt or ('signingConfigs.release' not in atxt and 'signingConfigs.getByName("release")' not in atxt):
                continue
            updated_atxt = atxt.replace('signingConfigs.release', 'signingConfigs.debug').replace('signingConfigs.getByName("release")', 'signingConfigs.getByName("debug")')
            if updated_atxt != atxt:
                write_text(ap, updated_atxt)
                print('No valid keystore found -> safely switched release signing to debug key')

    tpl_gp = read_text(os.path.join(tpl_dir, 'gradle.properties'))
    proj_gp_path = os.path.join(proj_dir, 'gradle.properties')
    proj_gp = read_text(proj_gp_path)
    additions = []
    for line in tpl_gp.splitlines():
        s = line.strip()
        if not s or s.startswith('#') or '=' not in s:
            continue
        k = s.split('=', 1)[0].strip()
        if k not in proj_gp:
            additions.append(s)
    for k, val in [
        ('org.gradle.jvmargs', '-Xmx4096m -XX:MaxMetaspaceSize=1024m -XX:+UseParallelGC -Dfile.encoding=UTF-8'),
        ('android.useAndroidX', 'true'),
        ('android.enableJetifier', 'true'),
        ('org.gradle.caching', 'true'),
        ('org.gradle.parallel', 'true'),
        ('org.gradle.daemon', 'true'),
        ('kotlin.incremental', 'true')
    ]:
        if k not in proj_gp and all(not a.startswith(k + '=') for a in additions):
            additions.append(k + '=' + val)
    if additions:
        prefix = proj_gp + ('\n' if proj_gp and not proj_gp.endswith('\n') else '')
        write_text(proj_gp_path, prefix + '\n'.join(additions) + '\n')

mf_path = os.path.join(proj_dir, 'app/src/main/AndroidManifest.xml')
if os.path.isfile(mf_path):
    mf_txt = read_text(mf_path)
    if mf_txt and 'android.permission.INTERNET' not in mf_txt and '<application' in mf_txt:
        mf_next = mf_txt.replace('<application', '<uses-permission android:name="android.permission.INTERNET"/>\n    <application', 1)
        if mf_next != mf_txt:
            write_text(mf_path, mf_next)
            print('Injected android.permission.INTERNET into AndroidManifest.xml')
`;

const PY_CHECK_GEN = String.raw`import os, re
for r, _, fs in os.walk('lib'):
    for fn in fs:
        if not fn.endswith('.dart'):
            continue
        p = os.path.join(r, fn)
        txt = open(p, encoding='utf-8', errors='ignore').read()
        for m in re.finditer(r'part\s+[\x22\x27]([^\x22\x27]+\.(?:g|freezed)\.dart)[\x22\x27]', txt):
            if not os.path.isfile(os.path.join(r, m.group(1))):
                print('yes')
                raise SystemExit(0)
`;

const PY_SELF_HEAL = String.raw`import os, re, shutil, subprocess, sys

log_path = sys.argv[1]
log_txt = open(log_path, 'r', encoding='utf-8', errors='ignore').read()
healed = []

def read_text(p):
    try:
        with open(p, 'r', encoding='utf-8', errors='ignore') as f:
            return f.read()
    except Exception:
        return ''

def write_text(p, txt):
    with open(p, 'w', encoding='utf-8') as f:
        f.write(txt)

if 'Namespace not specified' in log_txt:
    pub_cache = os.environ.get('PUB_CACHE') or os.path.expanduser('~/.pub-cache')
    search_roots = ['android', pub_cache]
    for root_base in search_roots:
        if not root_base or not os.path.isdir(root_base):
            continue
        for r, _, files in os.walk(root_base):
            for fname in ('build.gradle', 'build.gradle.kts'):
                if fname not in files:
                    continue
                gp = os.path.join(r, fname)
                gtxt = read_text(gp)
                if re.search(r'\bnamespace\b\s*(?:=|\s)', gtxt) or not re.search(r'\bandroid\s*\{', gtxt):
                    continue
                mf = os.path.join(r, 'src/main/AndroidManifest.xml')
                mtxt = read_text(mf)
                m = re.search(r'package\s*=\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', mtxt)
                if m:
                    pkg = m.group(1).strip()
                    ns_line = f'    namespace "{pkg}"' if fname == 'build.gradle' else f'    namespace = "{pkg}"'
                    gtxt = re.sub(r'(\bandroid\s*\{)', lambda match: match.group(1) + '\n' + ns_line, gtxt, count=1)
                    write_text(gp, gtxt)
                    healed.append('namespace:' + pkg)

if 'requires core library desugaring' in log_txt or 'coreLibraryDesugaring' in log_txt:
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt:
            continue
        changed = False
        if p.endswith('.kts'):
            if 'isCoreLibraryDesugaringEnabled' not in txt:
                if 'compileOptions {' in txt:
                    txt = txt.replace('compileOptions {', 'compileOptions {\n        isCoreLibraryDesugaringEnabled = true')
                    changed = True
                elif 'android {' in txt:
                    txt = txt.replace('android {', 'android {\n    compileOptions {\n        isCoreLibraryDesugaringEnabled = true\n    }', 1)
                    changed = True
            if 'desugar_jdk_libs' not in txt:
                txt += '\ndependencies {\n    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")\n}\n'
                changed = True
        else:
            if 'coreLibraryDesugaringEnabled' not in txt:
                if 'compileOptions {' in txt:
                    txt = txt.replace('compileOptions {', 'compileOptions {\n        coreLibraryDesugaringEnabled true')
                    changed = True
                elif 'android {' in txt:
                    txt = txt.replace('android {', 'android {\n    compileOptions {\n        coreLibraryDesugaringEnabled true\n    }', 1)
                    changed = True
            if 'desugar_jdk_libs' not in txt:
                txt += '\ndependencies {\n    coreLibraryDesugaring "com.android.tools:desugar_jdk_libs:2.1.4"\n}\n'
                changed = True
        if changed:
            write_text(p, txt)
            healed.append('desugaring')

m_min = re.search(r'minSdk(?:Version)?\s*(?:\(\s*\d+\s*\)|\d+)\s+cannot be smaller than version\s+(\d+)', log_txt)
if m_min:
    req_min = m_min.group(1)
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt:
            continue
        new_txt = re.sub(r'(minSdk(?:Version)?\s*(?:=|\(|\s)\s*)(?:flutter\.minSdkVersion|\d+)', lambda m: m.group(1) + req_min, txt)
        if new_txt != txt:
            write_text(p, new_txt)
            healed.append('minSdk:' + req_min)

m_csdk = re.search(r'compile against version (\d+) or later', log_txt)
if m_csdk or 'attr/lStar' in log_txt:
    req_sdk = max(36, int(m_csdk.group(1)) if m_csdk else 36)
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt:
            continue
        new_txt = re.sub(r'(compileSdk(?:Version)?\s*(?:=|\(|\s)\s*)(?:flutter\.compileSdkVersion|\d+)', lambda m: m.group(1) + str(req_sdk), txt)
        if new_txt != txt:
            write_text(p, new_txt)
            healed.append('compileSdk:' + str(req_sdk))

if any(k in log_txt for k in ('key.properties', 'keystore', 'Keystore file', 'signingConfig', 'validateSigningRelease')):
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if txt:
            ntxt = txt.replace('signingConfigs.release', 'signingConfigs.debug').replace('signingConfigs.getByName("release")', 'signingConfigs.getByName("debug")')
            if ntxt != txt:
                write_text(p, ntxt)
                healed.append('signing_debug')

if any(k in log_txt for k in ('R8', 'Missing classes detected', 'minifyEnabled', 'isMinifyEnabled')):
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if txt:
            ntxt = re.sub(r'\bminifyEnabled\s+true\b', 'minifyEnabled false', txt)
            ntxt = re.sub(r'\bisMinifyEnabled\s*=\s*true\b', 'isMinifyEnabled = false', ntxt)
            if ntxt != txt:
                write_text(p, ntxt)
    healed.append('no_shrink')

if any(k in log_txt for k in ('Cannot fit requested classes in a single dex file', 'multiDexEnabled', 'MultiDex')):
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt or 'multiDexEnabled' in txt or 'isMultiDexEnabled' in txt:
            continue
        if 'defaultConfig {' in txt:
            ins = '        isMultiDexEnabled = true\n' if p.endswith('.kts') else '        multiDexEnabled true\n'
            write_text(p, txt.replace('defaultConfig {', 'defaultConfig {\n' + ins, 1))
            healed.append('multidex')

if 'File google-services.json is missing' in log_txt and not os.path.isfile('android/app/google-services.json'):
    pkg = 'com.flutterforge.app'
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        m = re.search(r'applicationId\s*(?:=|\s)\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', read_text(p))
        if m:
            pkg = m.group(1).strip()
            break
    os.makedirs('android/app', exist_ok=True)
    gs = '{"project_info":{"project_number":"1","project_id":"flutterforge-app"},"client":[{"client_info":{"mobilesdk_app_id":"1:1:android:1","android_client_info":{"package_name":"' + pkg + '"}},"api_key":[{"current_key":"AIzaSyFlutterForgePlaceholder0000000"}]}]}'
    write_text('android/app/google-services.json', gs)
    healed.append('google_services_stub')

if 'android:exported needs to be explicitly specified' in log_txt and os.path.isfile('android/app/src/main/AndroidManifest.xml'):
    mf_path = 'android/app/src/main/AndroidManifest.xml'
    mf = read_text(mf_path)
    new_mf = re.sub(r'(<(?:activity|service|receiver)\b(?![^>]*android:exported)[^>]*)(>)', lambda m: m.group(1) + ' android:exported="true"' + m.group(2), mf)
    if new_mf != mf:
        write_text(mf_path, new_mf)
        healed.append('manifest_exported')

if any(k in log_txt for k in ('No version of NDK matched', 'did not have a source.properties')):
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt:
            continue
        ntxt = re.sub(r'^\s*ndkVersion\s*(?:=|\s)\s*[\x22\x27][^\x22\x27]+[\x22\x27]\s*$', '    ndkVersion = flutter.ndkVersion' if p.endswith('.kts') else '    ndkVersion flutter.ndkVersion', txt, flags=re.M)
        if ntxt != txt:
            write_text(p, ntxt)
            healed.append('ndk_align')

if 'cannot tree shake icons fonts' in log_txt.lower():
    write_text('/tmp/ff_tree_shake', '1')
    healed.append('no_tree_shake')

if re.search(r'flavor|assembleRelease\s+not\s+found', log_txt, re.I) and not os.path.isfile('/tmp/ff_flavor'):
    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        m_blk = re.search(r'productFlavors\s*\{([\s\S]*?)\n\s*\}', txt)
        if m_blk:
            flvs = re.findall(r'^\s*(?:create\s*\(\s*[\x22\x27]|[\x22\x27]?)([a-zA-Z0-9_]+)(?:[\x22\x27]\s*\))?\s*\{', m_blk[1], re.M)
            flvs = [f for f in flvs if f and f != 'productFlavors']
            if flvs:
                pick = next((f for f in flvs if f.lower() in ('prod', 'production', 'release', 'live')), flvs[0])
                write_text('/tmp/ff_flavor', pick)
                healed.append('flavor:' + pick)
                break

print(','.join(healed))
`;

const PY_SELF_HEAL_V2 = String.raw`import os, re, shutil, subprocess, sys

log_path = sys.argv[1]
log_txt = open(log_path, 'r', encoding='utf-8', errors='ignore').read()
healed = []

def read_text(p):
    try:
        with open(p, 'r', encoding='utf-8', errors='ignore') as f:
            return f.read()
    except Exception:
        return ''

def write_text(p, txt):
    with open(p, 'w', encoding='utf-8') as f:
        f.write(txt)

if re.search(r'ApplicationExtension|build\.gradle|minimum supported version|Gradle version|evaluating root project|v1 embedding|flutter-gradle-plugin|Inconsistent JVM-target', log_txt, re.I):
    app_id = ''
    orig_ns = ''
    min_sdk = ''
    use_desugar = False
    for p in ('android/app/build.gradle', 'android/app/build.gradle.kts'):
        txt = read_text(p)
        if txt:
            if not app_id:
                m = re.search(r'applicationId\s*(?:=|\s)\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', txt)
                if m:
                    app_id = m.group(1).strip()
            if not orig_ns:
                mn = re.search(r'\bnamespace\s*(?:=|\s)\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', txt)
                if mn:
                    orig_ns = mn.group(1).strip()
            ms = re.search(r'minSdk(?:Version)?\s*(?:=|\(|\s)\s*(\d+)', txt)
            if ms and int(ms.group(1)) >= 21:
                min_sdk = ms.group(1)
            if 'coreLibraryDesugaring' in txt:
                use_desugar = True
    if not app_id and os.path.isfile('android/app/src/main/AndroidManifest.xml'):
        m = re.search(r'package\s*=\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]', read_text('android/app/src/main/AndroidManifest.xml'))
        if m:
            app_id = m.group(1).strip()
    ns_val = orig_ns or app_id

    if os.path.isdir('android/app/src'):
        shutil.rmtree('/tmp/ff_app_src_backup', ignore_errors=True)
        shutil.copytree('android/app/src', '/tmp/ff_app_src_backup')

    extra_files = []
    for root, _, files in os.walk('android'):
        for fn in files:
            if fn in ('google-services.json', 'key.properties') or fn.endswith(('.jks', '.keystore')):
                src = os.path.join(root, fn)
                dst = os.path.join('/tmp/ff_extras', os.path.relpath(src, 'android'))
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
                extra_files.append((dst, src))

    shutil.rmtree('android', ignore_errors=True)
    subprocess.run(['flutter', 'create', '--no-pub', '--platforms=android', '.'], check=True)

    if os.path.isdir('/tmp/ff_app_src_backup'):
        shutil.rmtree('android/app/src', ignore_errors=True)
        shutil.copytree('/tmp/ff_app_src_backup', 'android/app/src')
        shutil.rmtree('/tmp/ff_app_src_backup', ignore_errors=True)

    for dst, rel in extra_files:
        if os.path.isfile(dst):
            os.makedirs(os.path.dirname(rel), exist_ok=True)
            shutil.copy2(dst, rel)
    shutil.rmtree('/tmp/ff_extras', ignore_errors=True)

    for p in ('android/app/build.gradle.kts', 'android/app/build.gradle'):
        txt = read_text(p)
        if not txt:
            continue
        if app_id:
            txt = re.sub(r'(applicationId\s*(?:=|\s)\s*[\x22\x27])([^\x22\x27]+)([\x22\x27])', lambda m: m.group(1) + app_id + m.group(3), txt)
        if ns_val:
            txt = re.sub(r'(namespace\s*(?:=|\s)\s*[\x22\x27])([^\x22\x27]+)([\x22\x27])', lambda m: m.group(1) + ns_val + m.group(3), txt)
        if min_sdk:
            txt = re.sub(r'(minSdk(?:Version)?\s*(?:=|\s)\s*)(?:flutter\.minSdkVersion|\d+)', lambda m: m.group(1) + min_sdk, txt)
        if use_desugar and 'coreLibraryDesugaring' not in txt:
            if p.endswith('.kts'):
                if 'compileOptions {' in txt:
                    txt = txt.replace('compileOptions {', 'compileOptions {\n        isCoreLibraryDesugaringEnabled = true')
                elif 'android {' in txt:
                    txt = txt.replace('android {', 'android {\n    compileOptions {\n        isCoreLibraryDesugaringEnabled = true\n    }', 1)
                txt += '\ndependencies {\n    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")\n}\n'
            else:
                if 'compileOptions {' in txt:
                    txt = txt.replace('compileOptions {', 'compileOptions {\n        coreLibraryDesugaringEnabled true')
                elif 'android {' in txt:
                    txt = txt.replace('android {', 'android {\n    compileOptions {\n        coreLibraryDesugaringEnabled true\n    }', 1)
                txt += '\ndependencies {\n    coreLibraryDesugaring "com.android.tools:desugar_jdk_libs:2.1.4"\n}\n'
        write_text(p, txt)
    healed.append('android_v2_scaffold')

print(','.join(healed))
`;

const WORKFLOW_YAML = `name: FlutterForge Cloud Build
run-name: "FlutterForge #\${{ inputs.build_id }} (\${{ inputs.build_mode }})"

on:
  workflow_dispatch:
    inputs:
      build_id:
        description: "Unique FlutterForge Build ID"
        required: true
        type: string
      build_mode:
        description: "Build mode: debug, release, aab, split-apk, web"
        required: true
        default: "release"
        type: string
      source_ref:
        description: "Git ref containing project files (empty when remote/asset source is used)"
        required: false
        default: ""
        type: string
      source_url:
        description: "Optional remote URL / GitHub asset URL for up to 2GB sources"
        required: false
        default: ""
        type: string
      source_kind:
        description: "Remote source kind: git, gdrive, zip_url, gh_asset"
        required: false
        default: ""
        type: string
      source_branch:
        description: "Optional git branch for remote repo builds"
        required: false
        default: ""
        type: string
      flutter_channel:
        description: "Flutter SDK channel"
        required: false
        default: "stable"
        type: string
      flutter_version:
        description: "Optional Flutter version"
        required: false
        default: ""
        type: string
      build_flags:
        description: "Optional validated extra flutter build flags"
        required: false
        default: ""
        type: string

jobs:
  build:
    name: Build Flutter (\${{ inputs.build_mode }})
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - name: Checkout Project Source
        if: \${{ inputs.source_url == '' }}
        uses: actions/checkout@v4
        with:
          ref: \${{ inputs.source_ref || github.ref_name }}

      - name: Setup Java 21
        uses: actions/setup-java@v4
        with:
          distribution: "temurin"
          java-version: "21"

      - name: Setup Flutter SDK & Pub Cache
        uses: subosito/flutter-action@v2
        with:
          channel: \${{ inputs.flutter_channel || 'stable' }}
          flutter-version: \${{ inputs.flutter_version }}
          cache: true

      - name: Fetch Remote Project Source
        if: \${{ inputs.source_url != '' }}
        shell: bash
        env:
          BUILD_ID: \${{ inputs.build_id }}
          BUILD_MODE: \${{ inputs.build_mode }}
          SRC_URL: \${{ inputs.source_url }}
          SRC_KIND: \${{ inputs.source_kind }}
          SRC_BRANCH: \${{ inputs.source_branch }}
          GH_TOKEN: \${{ github.token }}
        run: |
          set -o pipefail
          {
            echo "=== FlutterForge Build #\$BUILD_ID ==="
            echo "Mode: \$BUILD_MODE"
            echo "Started: \$(date -u +"%Y-%m-%d %H:%M:%S UTC")"
            echo "Fetching project source (\${SRC_KIND:-remote})..."
            echo "${b64(PY_FETCH_REMOTE)}" | base64 -d | python3 -
          } 2>&1 | tee -a build-log.txt

      - name: Normalize Pubspec & Dependencies
        shell: bash
        env:
          BUILD_ID: \${{ inputs.build_id }}
          BUILD_MODE: \${{ inputs.build_mode }}
        run: |
          set -o pipefail
          {
            if [ ! -f "build-log.txt" ]; then
              echo "=== FlutterForge Build #\$BUILD_ID ==="
              echo "Mode: \$BUILD_MODE"
              echo "Started: \$(date -u +"%Y-%m-%d %H:%M:%S UTC")"
              echo ""
            fi
            if [ ! -f "pubspec.yaml" ]; then
              FOUND=\$(find . -maxdepth 4 -name "pubspec.yaml" | head -n 1)
              if [ -n "\$FOUND" ]; then
                PROJ_DIR=\$(dirname "\$FOUND")
                echo "Detected nested Flutter project in \$PROJ_DIR, syncing to root..."
                cp -rf "\$PROJ_DIR"/. .
              fi
            fi
            rm -f android/local.properties .flutter-plugins .flutter-plugins-dependencies
            echo "${b64(PY_PRE_PUBSPEC)}" | base64 -d | python3 -
          } 2>&1 | tee -a build-log.txt

      - name: Prepare Android Scaffolding
        if: inputs.build_mode != 'web'
        shell: bash
        run: |
          set -o pipefail
          {
            if [ ! -d "android" ]; then
              echo "Android folder missing -> generating Android v2 scaffolding..."
              flutter create --no-pub --platforms=android .
            fi
            chmod +x android/gradlew 2>/dev/null || true

            rm -rf /tmp/ff_tpl
            flutter create --no-pub --platforms=android /tmp/ff_tpl >/dev/null 2>&1 || true
            echo "${b64(PY_ANDROID_ALIGN)}" | base64 -d | python3 -
            rm -rf /tmp/ff_tpl
          } 2>&1 | tee -a build-log.txt

      - name: Prepare Web Scaffolding
        if: inputs.build_mode == 'web'
        shell: bash
        run: |
          set -o pipefail
          {
            if [ ! -d "web" ]; then
              echo "Web folder missing -> generating Flutter Web scaffolding..."
              flutter create --no-pub --platforms=web .
            fi
          } 2>&1 | tee -a build-log.txt

      - name: Cache Gradle Dependencies
        if: inputs.build_mode != 'web'
        uses: actions/cache@v4
        continue-on-error: true
        with:
          path: |
            ~/.gradle/caches
            ~/.gradle/wrapper
          key: gradle-\${{ runner.os }}-\${{ hashFiles('android/**/*.gradle*', 'android/gradle/wrapper/gradle-wrapper.properties') }}
          restore-keys: |
            gradle-\${{ runner.os }}-

      - name: Install Flutter Packages
        shell: bash
        run: |
          set -o pipefail
          {
            echo ""
            echo "=== flutter pub get ==="
            if ! (flutter pub get || (echo "Clearing stale pubspec.lock..." && rm -f pubspec.lock && flutter pub get) || (echo "Retrying with flutter pub upgrade..." && flutter pub upgrade) || (echo "Retrying with major-versions..." && flutter pub upgrade --major-versions)); then
              echo "Resolving SDK-pinned dependency conflicts..."
              echo "${b64(PY_PUB_RESCUE)}" | base64 -d | python3 -
              flutter pub get
            fi
            if [ -f "l10n.yaml" ]; then
              echo "Generating localizations..."
              flutter gen-l10n || true
            fi
            if grep -q "build_runner" pubspec.yaml 2>/dev/null; then
              if grep -rqE "part ['\\"].*\\.(g|freezed)\\.dart['\\"]" lib/ 2>/dev/null; then
                MISSING_GEN=\$(echo "${b64(PY_CHECK_GEN)}" | base64 -d | python3 -)
                if [ "\$MISSING_GEN" = "yes" ]; then
                  echo "Detected missing generated files -> running build_runner..."
                  dart run build_runner build --delete-conflicting-outputs || true
                fi
              fi
            fi
          } 2>&1 | tee -a build-log.txt

      - name: Prepare Auto-Heal Engine
        shell: bash
        run: |
          echo "${b64(PY_SELF_HEAL)}" | base64 -d > /tmp/ff_heal.py

      - name: Prepare Android Recovery Engine
        shell: bash
        run: |
          echo "${b64(PY_SELF_HEAL_V2)}" | base64 -d > /tmp/ff_heal_v2.py

      - name: Build Flutter Binary
        shell: bash
        env:
          BUILD_MODE: \${{ inputs.build_mode }}
          BUILD_FLAGS: \${{ inputs.build_flags }}
        run: |
          set -o pipefail
          EXTRA_ARGS="\${BUILD_FLAGS//--universal/}"
          if [ "\$BUILD_MODE" = "release" ] || [ "\$BUILD_MODE" = "debug" ]; then
            if ! echo "\$BUILD_FLAGS" | grep -q -- "--universal" && ! echo "\$EXTRA_ARGS" | grep -q -- "--target-platform"; then
              EXTRA_ARGS="\$EXTRA_ARGS --target-platform android-arm64"
            fi
          fi
          run_build() {
            local MODE="\$1"
            if [ "\$MODE" = "debug" ]; then
              flutter build apk --debug \$EXTRA_ARGS
            elif [ "\$MODE" = "aab" ]; then
              flutter build appbundle --release \$EXTRA_ARGS
            elif [ "\$MODE" = "split-apk" ]; then
              flutter build apk --release --split-per-abi \$EXTRA_ARGS
            elif [ "\$MODE" = "web" ]; then
              flutter build web --release \$EXTRA_ARGS
            else
              flutter build apk --release \$EXTRA_ARGS
            fi
          }

          BUILD_OK=0
          for ATTEMPT in 1 2 3 4; do
            TMP_LOG=\$(mktemp)
            echo "" | tee -a build-log.txt
            echo "=== flutter build (\$BUILD_MODE) attempt #\$ATTEMPT ===" | tee -a build-log.txt
            if run_build "\$BUILD_MODE" 2>&1 | tee -a build-log.txt "\$TMP_LOG"; then
              BUILD_OK=1
              rm -f "\$TMP_LOG"
              break
            fi

            HEAL_RES=\$(python3 /tmp/ff_heal.py "\$TMP_LOG")
            if [ -z "\$HEAL_RES" ]; then
              HEAL_RES=\$(python3 /tmp/ff_heal_v2.py "\$TMP_LOG")
            fi
            rm -f "\$TMP_LOG"
            if [ -z "\$HEAL_RES" ]; then
              break
            fi
            echo "Auto-healed build issue [\$HEAL_RES], retrying..." | tee -a build-log.txt
            if echo "\$HEAL_RES" | grep -q "no_shrink"; then
              EXTRA_ARGS="\$EXTRA_ARGS --no-shrink"
            fi
            if [ -f "/tmp/ff_tree_shake" ] && ! echo "\$EXTRA_ARGS" | grep -q -- "--no-tree-shake-icons"; then
              EXTRA_ARGS="\$EXTRA_ARGS --no-tree-shake-icons"
            fi
            if [ -f "/tmp/ff_flavor" ] && ! echo "\$EXTRA_ARGS" | grep -q -- "--flavor"; then
              FLV=\$(cat /tmp/ff_flavor 2>/dev/null || echo "")
              [ -n "\$FLV" ] && EXTRA_ARGS="\$EXTRA_ARGS --flavor \$FLV"
            fi
            if echo "\$HEAL_RES" | grep -q "android_v2_scaffold"; then
              flutter pub get 2>&1 | tee -a build-log.txt || true
            fi
          done

          if [ "\$BUILD_OK" -ne 1 ]; then
            exit 1
          fi
          printf '%s' "\$EXTRA_ARGS" > /tmp/ff_extra_args

      - name: Optimize APK Size for Telegram
        if: success() && (inputs.build_mode == 'release' || inputs.build_mode == 'debug')
        shell: bash
        env:
          BUILD_MODE: \${{ inputs.build_mode }}
        run: |
          EXTRA_ARGS=\$(cat /tmp/ff_extra_args 2>/dev/null || echo "")
          APK_TARGET="app-release.apk"
          [ "\$BUILD_MODE" = "debug" ] && APK_TARGET="app-debug.apk"
          OUT_APK=\$(find build/app/outputs -type f -name "\$APK_TARGET" | head -n 1)
          [ -z "\$OUT_APK" ] && OUT_APK=\$(find build/app/outputs -type f -name "*.apk" ! -name "*androidTest*" | head -n 1)
          if [ -n "\$OUT_APK" ] && [ -f "\$OUT_APK" ]; then
            APK_BYTES=\$(wc -c < "\$OUT_APK" 2>/dev/null || echo 0)
            if [ "\$APK_BYTES" -gt 50000000 ] && ! echo "\$EXTRA_ARGS" | grep -q "split-debug-info"; then
              echo "APK (\$APK_BYTES bytes) > 47.7 MB -> optimizing arm64 APK for direct Telegram delivery..." | tee -a build-log.txt
              cp -f "\$OUT_APK" /tmp/ff_apk_backup.apk || true
              OPT_OK=0
              if [ "\$BUILD_MODE" = "debug" ]; then
                if flutter build apk --debug --target-platform android-arm64 \$EXTRA_ARGS 2>&1 | tee -a build-log.txt; then
                  OPT_OK=1
                fi
              else
                mkdir -p /tmp/ff_dbg
                if flutter build apk --release --target-platform android-arm64 --split-debug-info=/tmp/ff_dbg \$EXTRA_ARGS 2>&1 | tee -a build-log.txt; then
                  OPT_OK=1
                fi
              fi
              NEW_APK=\$(find build/app/outputs -type f -name "\$APK_TARGET" | head -n 1)
              NEW_BYTES=0
              [ -n "\$NEW_APK" ] && [ -f "\$NEW_APK" ] && NEW_BYTES=\$(wc -c < "\$NEW_APK" 2>/dev/null || echo 0)
              if [ "\$OPT_OK" -eq 1 ] && [ "\$NEW_BYTES" -gt 0 ] && [ "\$NEW_BYTES" -lt "\$APK_BYTES" ]; then
                rm -f /tmp/ff_apk_backup.apk
              else
                mkdir -p "\$(dirname "\$OUT_APK")"
                mv -f /tmp/ff_apk_backup.apk "\$OUT_APK" || true
              fi
            fi
          fi

      - name: Collect Build Artifacts
        if: success()
        shell: bash
        env:
          BUILD_MODE: \${{ inputs.build_mode }}
        run: |
          mkdir -p output
          MODE="\$BUILD_MODE"
          if [ "\$MODE" = "web" ]; then
            python3 -c "import os, zipfile; z=zipfile.ZipFile('output/flutter-web-build.zip','w',zipfile.ZIP_DEFLATED); [z.write(os.path.join(r,f), os.path.relpath(os.path.join(r,f),'build/web')) for r,_,fs in os.walk('build/web') for f in fs]; z.close()"
          elif [ "\$MODE" = "split-apk" ]; then
            PRIMARY=\$(find build/app/outputs -type f -name "*arm64-v8a*.apk" ! -name "*androidTest*" | head -n 1)
            [ -z "\$PRIMARY" ] && PRIMARY=\$(find build/app/outputs -type f -name "*armeabi-v7a*.apk" ! -name "*androidTest*" | head -n 1)
            [ -z "\$PRIMARY" ] && PRIMARY=\$(find build/app/outputs -type f -name "*.apk" ! -name "*androidTest*" | head -n 1)
            [ -n "\$PRIMARY" ] && cp "\$PRIMARY" output/
          elif [ "\$MODE" = "aab" ]; then
            PRIMARY=\$(find build/app/outputs -type f -name "app-release.aab" | head -n 1)
            [ -z "\$PRIMARY" ] && PRIMARY=\$(find build/app/outputs -type f -name "*.aab" | head -n 1)
            [ -n "\$PRIMARY" ] && cp "\$PRIMARY" output/
          elif [ "\$MODE" = "debug" ]; then
            PRIMARY=\$(find build/app/outputs -type f -name "app-debug.apk" | head -n 1)
            [ -z "\$PRIMARY" ] && PRIMARY=\$(find build/app/outputs -type f -name "*.apk" ! -name "*androidTest*" | head -n 1)
            [ -n "\$PRIMARY" ] && cp "\$PRIMARY" output/
          else
            PRIMARY=\$(find build/app/outputs -type f -name "app-release.apk" | head -n 1)
            [ -z "\$PRIMARY" ] && PRIMARY=\$(find build/app/outputs -type f -name "*.apk" ! -name "*androidTest*" | head -n 1)
            [ -n "\$PRIMARY" ] && cp "\$PRIMARY" output/
          fi
          ls -lh output/

      - name: Upload Build Output
        if: success()
        uses: actions/upload-artifact@v4
        with:
          name: flutterforge-output-\${{ inputs.build_id }}
          path: output/
          if-no-files-found: error
          retention-days: 1

      - name: Upload Build Log (.txt)
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: flutterforge-log-\${{ inputs.build_id }}
          path: build-log.txt
          if-no-files-found: ignore
          retention-days: 1
`;

const README_CONTENT = `# FlutterForge Cloud Build Workspace

This repository was automatically initialized by **FlutterForge Bot**.
It stores temporary build branches and the automated Flutter build workflow.
`;

function sanitizeApiError(rawText, status) {
  const s = String(rawText || '').trim();
  if (!s || /<html[\s>]|<!doctype/i.test(s)) {
    if (status === 502) return 'Bad Gateway (koneksi server build sedang padat)';
    if (status === 503) return 'Service Unavailable (server build sementara sibuk)';
    if (status === 504) return 'Gateway Timeout (server lambat merespons)';
    if (status === 429) return 'Rate limit tercapai, tunggu beberapa saat';
    return `HTTP ${status || 'Network Error'}`;
  }
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function getToken(overrideToken) {
  const token = String(overrideToken || db.getGithubToken() || '').trim();
  if (!token) {
    throw new GitHubError('Token GitHub belum diatur. Gunakan /setgithub <token>.');
  }
  return token;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function ghRequest(endpoint, { method = 'GET', body, token, headers = {}, raw = false, retries = 4 } = {}) {
  const auth = getToken(token);
  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE}${endpoint}`;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'FlutterForge-Bot/5.0',
          ...(body && typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...headers
        },
        body
      });

      if (RETRYABLE_HTTP.has(res.status) && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const delay = retryAfter > 0 ? retryAfter * 1000 : Math.min(15000, 1500 * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      if (raw) return res;
      if (res.status === 204) return {};

      const text = await res.text();
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch (_) {
        json = { message: sanitizeApiError(text, res.status) };
      }

      if (res.status === 403 && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const rawMsg = String(json?.message || text || '');
        if (retryAfter > 0 || /secondary rate limit|rate limit exceeded/i.test(rawMsg)) {
          const delay = retryAfter > 0 ? (retryAfter + 1) * 1000 : Math.min(20000, 2500 * Math.pow(2, attempt));
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
      }

      if (!res.ok) {
        const msg = sanitizeApiError(json?.message || text, res.status);
        throw new GitHubError(`Server Build (${res.status}): ${msg}`, res.status);
      }
      return json;
    } catch (err) {
      if (err instanceof GitHubError && !RETRYABLE_HTTP.has(err.status)) throw err;
      if (attempt >= retries) {
        if (err instanceof GitHubError) throw err;
        const msg = err?.name === 'AbortError' ? 'Koneksi timeout ke server build' : String(err?.message || err);
        throw new GitHubError(`Koneksi Server Build gagal: ${sanitizeApiError(msg, 0)}`, 0);
      }
      const delay = Math.min(15000, 1500 * Math.pow(2, attempt));
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new GitHubError('Gagal terhubung ke server build.', 0);
}

async function downloadWithRedirect(url, token, retries = 3) {
  const auth = getToken(token);
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${auth}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'FlutterForge-Bot/5.0'
        }
      }, 60000);

      if (RETRYABLE_HTTP.has(res.status) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
        continue;
      }

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new GitHubError('Tautan unduhan hasil tidak ditemukan.');
        const target = await fetchWithTimeout(loc, { headers: { 'User-Agent': 'FlutterForge-Bot/5.0' } }, 120000);
        if (RETRYABLE_HTTP.has(target.status) && attempt < retries) {
          await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
          continue;
        }
        if (!target.ok) throw new GitHubError(`Gagal mengunduh file hasil (HTTP ${target.status})`, target.status);
        return Buffer.from(await target.arrayBuffer());
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new GitHubError(`Gagal mengunduh artifact/log (${res.status}): ${sanitizeApiError(text, res.status)}`, res.status);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (err instanceof GitHubError && !RETRYABLE_HTTP.has(err.status)) throw err;
      if (attempt >= retries) {
        if (err instanceof GitHubError) throw err;
        throw new GitHubError(`Gagal mengunduh file: ${sanitizeApiError(err?.message || err, 0)}`);
      }
      await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
    }
  }
  throw new GitHubError('Gagal mengunduh file hasil build.');
}

async function downloadWithRedirectToFile(url, destFilePath, token, retries = 3) {
  const auth = getToken(token);
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${auth}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'FlutterForge-Bot/5.0'
        }
      }, 60000);

      if (RETRYABLE_HTTP.has(res.status) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
        continue;
      }

      let streamResp = res;
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new GitHubError('Tautan unduhan hasil tidak ditemukan.');
        streamResp = await fetchWithTimeout(loc, { headers: { 'User-Agent': 'FlutterForge-Bot/5.0' } }, 15 * 60 * 1000);
        if (RETRYABLE_HTTP.has(streamResp.status) && attempt < retries) {
          await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
          continue;
        }
      }

      if (!streamResp.ok) {
        const text = await streamResp.text().catch(() => '');
        throw new GitHubError(`Gagal mengunduh file hasil (${streamResp.status}): ${sanitizeApiError(text, streamResp.status)}`, streamResp.status);
      }

      fs.mkdirSync(path.dirname(destFilePath), { recursive: true });
      await pipeline(Readable.fromWeb(streamResp.body), fs.createWriteStream(destFilePath));
      return destFilePath;
    } catch (err) {
      if (err instanceof GitHubError && !RETRYABLE_HTTP.has(err.status)) throw err;
      if (attempt >= retries) {
        if (err instanceof GitHubError) throw err;
        throw new GitHubError(`Gagal mengunduh file: ${sanitizeApiError(err?.message || err, 0)}`);
      }
      await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
    }
  }
  throw new GitHubError('Gagal mengunduh file hasil build.');
}

async function verifyToken(tokenOverride) {
  const user = await ghRequest('/user', { token: tokenOverride, retries: 2 });
  return {
    login: user.login,
    name: user.name || user.login,
    url: user.html_url
  };
}

async function getRepoInfo(owner, repo, token) {
  return ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { token });
}

async function ensureFileContent(owner, repo, branch, filePath, contentText, commitMsg, token) {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  let existingSha = null;
  let existingDecoded = null;
  try {
    const existing = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`, { token });
    existingSha = existing?.sha || null;
    if (existing?.content) {
      existingDecoded = Buffer.from(existing.content, 'base64').toString('utf8');
    }
  } catch (err) {
    if (err.status !== 404) throw err;
  }

  if (existingDecoded === contentText) {
    return { updated: false, sha: existingSha };
  }

  const payload = {
    message: commitMsg,
    content: Buffer.from(contentText, 'utf8').toString('base64'),
    branch
  };
  if (existingSha) payload.sha = existingSha;

  const res = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`, {
    method: 'PUT',
    token,
    body: JSON.stringify(payload)
  });
  return { updated: true, sha: res?.content?.sha || null };
}

const repoEnsureInFlight = new Map();
const recentRepoDeletes = new Map();

async function ensureBuildRepoInternal({ forceSyncWorkflow = false, token = null, repoName = '' } = {}) {
  const auth = getToken(token);
  const user = await verifyToken(auth);
  const settings = db.getSettings();
  const owner = user.login;
  const repo = repoName || settings.githubRepo || config.github?.repoName || 'WORK-1';
  const repoFullKey = `${owner}/${repo}`;

  const deletedAt = recentRepoDeletes.get(repoFullKey);
  if (deletedAt) {
    const elapsed = Date.now() - deletedAt;
    if (elapsed < 2000) {
      await new Promise((r) => setTimeout(r, 2000 - elapsed));
    }
    recentRepoDeletes.delete(repoFullKey);
  }

  let repoData = null;
  let created = false;
  try {
    repoData = await getRepoInfo(owner, repo, auth);
  } catch (err) {
    if (err.status !== 404) throw err;
    try {
      repoData = await ghRequest('/user/repos', {
        method: 'POST',
        token: auth,
        body: JSON.stringify({
          name: repo,
          description: 'FlutterForge Cloud Build Workspace (Auto-Created)',
          private: config.github?.privateRepo !== false,
          auto_init: true
        })
      });
      created = true;
      await new Promise((r) => setTimeout(r, 1000));
    } catch (createErr) {
      if (createErr.status === 422) {
        await new Promise((r) => setTimeout(r, 1000));
        repoData = await getRepoInfo(owner, repo, auth);
      } else {
        throw createErr;
      }
    }
  }

  const defaultBranch = repoData?.default_branch || 'main';
  let hasHead = false;
  try {
    await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, { token: auth });
    hasHead = true;
  } catch (err) {
    if (err.status === 404) {
      await ensureFileContent(owner, repo, defaultBranch, 'README.md', README_CONTENT, 'chore: initialize FlutterForge workspace', auth);
      hasHead = true;
    } else {
      throw err;
    }
  }

  const wf = await ensureFileContent(
    owner,
    repo,
    defaultBranch,
    WORKFLOW_PATH,
    WORKFLOW_YAML,
    forceSyncWorkflow ? 'chore: sync FlutterForge build workflow' : 'ci: setup FlutterForge automated build workflow',
    auth
  );

  if (created && !hasHead) {
    await ensureFileContent(owner, repo, defaultBranch, 'README.md', README_CONTENT, 'docs: update FlutterForge workspace README', auth);
  }

  if (created || wf.updated) {
    await new Promise((r) => setTimeout(r, 1200));
  }

  return {
    owner,
    repo,
    token: auth,
    defaultBranch,
    created,
    workflowUpdated: wf.updated,
    htmlUrl: repoData?.html_url || `https://github.com/${owner}/${repo}`
  };
}

async function ensureBuildRepo(opts = {}) {
  const auth = getToken(opts.token);
  const settings = db.getSettings();
  const repo = opts.repoName || settings.githubRepo || config.github?.repoName || 'WORK-1';
  const lockKey = `${crypto.createHash('sha256').update(auth).digest('hex').slice(0, 12)}:${repo}`;

  if (repoEnsureInFlight.has(lockKey)) {
    return repoEnsureInFlight.get(lockKey);
  }
  const p = ensureBuildRepoInternal(opts).finally(() => {
    repoEnsureInFlight.delete(lockKey);
  });
  repoEnsureInFlight.set(lockKey, p);
  return p;
}

const SKIP_SEGMENTS = new Set(['.git', 'node_modules', 'build', '.dart_tool', '.idea', '.gradle', '__MACOSX']);

function collectLocalFiles(rootDir) {
  const out = [];
  function walk(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_SEGMENTS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push({ full, rel });
      }
    }
  }
  walk(rootDir);
  return out;
}

async function pushDirectoryToBranch(owner, repo, defaultBranch, targetBranch, localDir, buildId, token) {
  const auth = getToken(token);
  const files = collectLocalFiles(localDir);
  if (!files.length) throw new GitHubError('Tidak ada file valid di dalam proyek yang diunggah.');

  const refData = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, { token: auth });
  const baseSha = refData?.object?.sha;
  if (!baseSha) throw new GitHubError('Gagal membaca commit dasar repositori build.');

  const treeEntries = [];
  const batchSize = 8;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const createdBlobs = await Promise.all(batch.map(async (f) => {
      const content = fs.readFileSync(f.full).toString('base64');
      const blob = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`, {
        method: 'POST',
        token: auth,
        body: JSON.stringify({ content, encoding: 'base64' })
      });
      return {
        path: f.rel,
        mode: '100644',
        type: 'blob',
        sha: blob.sha
      };
    }));
    treeEntries.push(...createdBlobs);
  }

  const tree = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`, {
    method: 'POST',
    token: auth,
    body: JSON.stringify({ tree: treeEntries })
  });

  const commit = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`, {
    method: 'POST',
    token: auth,
    body: JSON.stringify({
      message: `build(${buildId}): upload Flutter project source`,
      tree: tree.sha,
      parents: [baseSha]
    })
  });

  await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`, {
    method: 'POST',
    token: auth,
    body: JSON.stringify({
      ref: `refs/heads/${targetBranch}`,
      sha: commit.sha
    })
  });

  return { fileCount: files.length, branch: targetBranch, commitSha: commit.sha };
}

async function deleteBranch(owner, repo, branch, token) {
  try {
    const auth = getToken(token);
    await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'DELETE',
      token: auth,
      retries: 1
    });
  } catch (_) {}
}

async function dispatchBuildWorkflow({
  owner,
  repo,
  defaultBranch,
  buildId,
  buildMode,
  sourceBranch = '',
  sourceUrl = '',
  sourceKind = '',
  sourceRemoteBranch = '',
  flutterChannel = '',
  buildFlags = '',
  token
}) {
  const auth = getToken(token);
  const settings = db.getSettings();
  const chosenChannel = String(flutterChannel || settings.flutterChannel || config.github?.flutterChannel || 'stable').trim();
  const flutterVersion = settings.flutterVersion || config.github?.flutterVersion || '';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/flutterforge-build.yml/dispatches`, {
        method: 'POST',
        token: auth,
        body: JSON.stringify({
          ref: defaultBranch,
          inputs: {
            build_id: String(buildId),
            build_mode: String(buildMode),
            source_ref: String(sourceBranch || ''),
            source_url: String(sourceUrl || ''),
            source_kind: String(sourceKind || ''),
            source_branch: String(sourceRemoteBranch || ''),
            flutter_channel: chosenChannel,
            flutter_version: String(flutterVersion),
            build_flags: String(buildFlags || '')
          }
        })
      });
      return;
    } catch (err) {
      if (err?.status === 422 && attempt < 2) {
        await new Promise((r) => setTimeout(r, 2500));
        continue;
      }
      throw err;
    }
  }
}

async function findWorkflowRun(owner, repo, buildId, attempts = 24, token) {
  const auth = getToken(token);
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((r) => setTimeout(r, i < 5 ? 1200 : 2000));
    try {
      const data = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?event=workflow_dispatch&per_page=50`, { token: auth, retries: 2 });
      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      const matched = runs.find((r) => String(r.name || '').includes(`#${buildId}`));
      if (matched) return matched;
    } catch (_) {}
  }
  return null;
}

async function cancelWorkflowRun(owner, repo, runId, token) {
  try {
    const auth = getToken(token);
    await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/cancel`, {
      method: 'POST',
      token: auth,
      retries: 1
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function getRunAndJobs(owner, repo, runId, token) {
  const auth = getToken(token);
  const [run, jobsResp] = await Promise.all([
    ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`, { token: auth, retries: 3 }),
    ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/jobs`, { token: auth, retries: 2 }).catch(() => ({ jobs: [] }))
  ]);
  const job = Array.isArray(jobsResp?.jobs) ? jobsResp.jobs[0] || null : null;
  return { run, job };
}

function friendlyStepName(rawName) {
  const name = String(rawName || '').toLowerCase();
  if (!name) return 'Sedang memproses build...';
  if (name.includes('checkout') || name.includes('fetch remote')) return 'Menyiapkan source proyek...';
  if (name.includes('java')) return 'Menyiapkan lingkungan Java...';
  if (name.includes('flutter sdk')) return 'Menyiapkan Flutter SDK...';
  if (name.includes('android') || name.includes('web scaffolding')) return 'Menyiapkan konfigurasi platform...';
  if (name.includes('cache gradle')) return 'Memuat cache Gradle...';
  if (name.includes('packages') || name.includes('pub')) return 'Mengunduh dependensi proyek...';
  if (name.includes('build flutter binary')) return 'Mengompilasi APK/AAB/Web...';
  if (name.includes('optimize apk')) return 'Mengoptimalkan ukuran APK untuk Telegram...';
  if (name.includes('collect') || name.includes('upload build output')) return 'Menyiapkan file hasil...';
  if (name.includes('log')) return 'Menyimpan log build...';
  return 'Sedang memproses build...';
}

function computeProgressFromJob(run, job) {
  const steps = Array.isArray(job?.steps) ? job.steps.filter((s) => s.number >= 1) : [];
  const failedStep = steps.find((s) => s.conclusion === 'failure')?.name || '';
  if (!run) return { percent: 15, stage: 'Menunggu server build...', failedStep: '' };
  if (run.status === 'queued') return { percent: 20, stage: 'Menunggu antrian server build...', failedStep: '' };
  if (run.status === 'completed') {
    return run.conclusion === 'success'
      ? { percent: 100, stage: 'Build selesai! Mengambil file hasil...', failedStep: '' }
      : { percent: 100, stage: `Build ${run.conclusion || 'gagal'}`, failedStep };
  }

  if (!steps.length) return { percent: 25, stage: 'Menyiapkan server build...', failedStep: '' };

  const completedCount = steps.filter((s) => s.status === 'completed').length;
  const activeStep = steps.find((s) => s.status === 'in_progress') || steps[completedCount] || steps[steps.length - 1];
  const ratio = completedCount / Math.max(1, steps.length);
  const percent = Math.min(92, Math.max(25, Math.round(25 + ratio * 65)));
  return {
    percent,
    stage: friendlyStepName(activeStep?.name),
    failedStep
  };
}

async function listArtifacts(owner, repo, runId, token) {
  const auth = getToken(token);
  const data = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/artifacts`, { token: auth });
  return Array.isArray(data?.artifacts) ? data.artifacts : [];
}

async function downloadArtifactOutputs(owner, repo, runId, buildId, outDir, token, mode = 'release') {
  const auth = getToken(token);
  fs.mkdirSync(outDir, { recursive: true });
  const artifacts = await listArtifacts(owner, repo, runId, auth);
  const outputArtifact = artifacts.find((a) => a.name === `flutterforge-output-${buildId}`)
    || artifacts.find((a) => a.name.startsWith('flutterforge-output'));

  const binaries = [];
  const acceptWebZip = mode === 'web';
  if (outputArtifact) {
    const zipTmp = path.join(outDir, `artifact-${buildId}.zip`);
    await downloadWithRedirectToFile(outputArtifact.archive_download_url, zipTmp, auth);
    const pyUnpack = [
      'import os, sys, zipfile, shutil',
      'zpath, out_dir, web_mode = sys.argv[1], sys.argv[2], sys.argv[3] == "1"',
      'exts = (".zip",) if web_mode else (".apk", ".aab")',
      'with zipfile.ZipFile(zpath, "r") as zf:',
      '    for info in zf.infolist():',
      '        if info.is_dir(): continue',
      '        bn = os.path.basename(info.filename)',
      '        if not bn.lower().endswith(exts): continue',
      '        dest = os.path.join(out_dir, bn)',
      '        with zf.open(info, "r") as src, open(dest, "wb") as dst:',
      '            shutil.copyfileobj(src, dst, 1024 * 1024)'
    ].join('\n');
    await execFileAsync('python3', ['-c', pyUnpack, zipTmp, outDir, acceptWebZip ? '1' : '0']);
    try { fs.rmSync(zipTmp, { force: true }); } catch (_) {}

    const fileRe = acceptWebZip ? /\.zip$/i : /\.(apk|aab)$/i;
    for (const fn of fs.readdirSync(outDir)) {
      if (!fileRe.test(fn)) continue;
      const dest = path.join(outDir, fn);
      const stat = fs.statSync(dest);
      if (stat.isFile()) {
        binaries.push({ file: dest, name: fn, size: stat.size });
      }
    }
  }

  // Strictly enforce 1 single output binary per build across all modes
  if (binaries.length > 1) {
    binaries.sort((a, b) => {
      const aPref = /app-(?:release|debug)\.(?:apk|aab)$/i.test(a.name) ? 2 : (/arm64-v8a/i.test(a.name) ? 1 : 0);
      const bPref = /app-(?:release|debug)\.(?:apk|aab)$/i.test(b.name) ? 2 : (/arm64-v8a/i.test(b.name) ? 1 : 0);
      return (bPref - aPref) || (b.size - a.size);
    });
    return [binaries[0]];
  }

  return binaries;
}

async function downloadBuildLogTxt(owner, repo, runId, jobId, buildId, outDir, token) {
  const auth = getToken(token);
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, `build-log-${buildId}.txt`);

  try {
    const artifacts = await listArtifacts(owner, repo, runId, auth);
    const logArtifact = artifacts.find((a) => a.name === `flutterforge-log-${buildId}`)
      || artifacts.find((a) => a.name.startsWith('flutterforge-log'));
    if (logArtifact) {
      const zipBuffer = await downloadWithRedirect(logArtifact.archive_download_url, auth);
      const zip = new AdmZip(zipBuffer);
      const txtEntry = zip.getEntries().find((e) => !e.isDirectory && e.entryName.endsWith('.txt'));
      if (txtEntry) {
        const content = txtEntry.getData();
        fs.writeFileSync(logFile, content);
        return { file: logFile, text: content.toString('utf8'), source: 'workflow-log-txt' };
      }
    }
  } catch (_) {}

  if (jobId) {
    try {
      const rawBuf = await downloadWithRedirect(`${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${jobId}/logs`, auth);
      fs.writeFileSync(logFile, rawBuf);
      return { file: logFile, text: rawBuf.toString('utf8'), source: 'github-job-logs' };
    } catch (_) {}
  }

  const fallbackText = `FlutterForge Build #${buildId} gagal.\nRun ID: ${runId}\nLog detail tidak tersedia.\n`;
  fs.writeFileSync(logFile, fallbackText, 'utf8');
  return { file: logFile, text: fallbackText, source: 'fallback' };
}

async function streamUploadReleaseAsset(uploadUrl, filePath, fileName, contentType, auth) {
  const stat = fs.statSync(filePath);
  const bodyStream = Readable.toWeb(fs.createReadStream(filePath));
  const res = await fetchWithTimeout(`${uploadUrl}?name=${encodeURIComponent(fileName)}`, {
    method: 'POST',
    duplex: 'half',
    headers: {
      Authorization: `Bearer ${auth}`,
      'Content-Type': contentType || 'application/octet-stream',
      'Content-Length': String(stat.size),
      'User-Agent': 'FlutterForge-Bot/5.0'
    },
    body: bodyStream
  }, 15 * 60 * 1000);

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new GitHubError(`Gagal mengunggah file ke Release (${res.status}): ${sanitizeApiError(errTxt, res.status)}`, res.status);
  }
  const asset = await res.json().catch(() => ({}));
  return { asset, size: stat.size };
}

async function uploadTempSourceZip(owner, repo, buildId, zipFilePath, token) {
  const auth = getToken(token);
  const tag = `src-${buildId.toLowerCase()}-${crypto.randomBytes(2).toString('hex')}`;
  const release = await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`, {
    method: 'POST',
    token: auth,
    body: JSON.stringify({
      tag_name: tag,
      name: `Temp Source #${buildId}`,
      body: 'Temporary staged source archive (auto-deleted after build).',
      prerelease: true
    })
  });

  const uploadUrl = String(release.upload_url || '').replace(/\{[^}]+\}$/, '');
  if (!uploadUrl) {
    throw new GitHubError('Upload URL sumber temporary tidak tersedia.');
  }

  try {
    const fileName = `source-${buildId.toLowerCase()}.zip`;
    const { asset, size } = await streamUploadReleaseAsset(uploadUrl, zipFilePath, fileName, 'application/zip', auth);
    const assetApiUrl = asset.url || (asset.id ? `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${asset.id}` : '');
    if (!assetApiUrl) throw new GitHubError('Gagal mendapatkan URL asset sumber.');
    return {
      releaseId: release.id,
      tagName: tag,
      assetId: asset.id,
      assetApiUrl,
      size
    };
  } catch (err) {
    await deleteRelease(owner, repo, release.id, tag, auth);
    throw err;
  }
}

async function deleteRelease(owner, repo, releaseId, tagName, token) {
  const auth = getToken(token);
  if (releaseId) {
    try {
      await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}`, {
        method: 'DELETE',
        token: auth,
        retries: 1
      });
    } catch (_) {}
  }
  if (tagName) {
    try {
      await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/tags/${encodeURIComponent(tagName)}`, {
        method: 'DELETE',
        token: auth,
        retries: 1
      });
    } catch (_) {}
  }
}

async function deleteRepo(owner, repo, token) {
  const auth = getToken(token);
  try {
    await ghRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      method: 'DELETE',
      token: auth,
      retries: 1
    });
    recentRepoDeletes.set(`${owner}/${repo}`, Date.now());
    return { deleted: true };
  } catch (err) {
    if (err?.status === 404) {
      return { deleted: true, alreadyGone: true };
    }
    if (err?.status === 403) {
      return { deleted: false, reason: 'missing_delete_repo_scope' };
    }
    return { deleted: false, reason: err?.message || 'delete_failed' };
  }
}

module.exports = {
  GitHubError,
  WORKFLOW_PATH,
  WORKFLOW_YAML,
  verifyToken,
  collectLocalFiles,
  ensureBuildRepo,
  pushDirectoryToBranch,
  deleteBranch,
  dispatchBuildWorkflow,
  findWorkflowRun,
  cancelWorkflowRun,
  getRunAndJobs,
  computeProgressFromJob,
  downloadArtifactOutputs,
  downloadBuildLogTxt,
  uploadTempSourceZip,
  deleteRelease,
  deleteRepo
};
