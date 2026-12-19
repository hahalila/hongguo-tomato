/**
 * build-mac-manual.js — 在 Windows 上手动组装 macOS .app 并打成 zip
 *
 * electron-builder v24 拒绝在 Windows 交叉打 mac 包，这里复刻其核心步骤：
 *   1. 下载 electron darwin 预构建包（按 arch）
 *   2. 解包为 <APP>.app，替换默认 app 目录为 app.asar
 *   3. 放入 sidecar（番茄下载器 mac 二进制）与 ffmpeg
 *   4. 改写 Info.plist（名称/标识/版本）
 *   5. 用 yazl 打 zip，显式写入 unix 权限位（Windows 文件系统不保留 +x）
 *
 * 用法：node scripts/build-mac-manual.js <arm64|x64>
 * 产物：dist/<显示名>-<版本>-mac-<arch>.zip（未签名，首次打开需右键->打开）
 *       在 macOS 上运行时（如 GitHub Actions macos runner）另产 .dmg 拖拽安装镜像
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const yauzl = require('yauzl');
const asar = require('@electron/asar');
const yazl = require('yazl');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const ELECTRON_VERSION = require(path.join(ROOT, 'node_modules/electron/package.json')).version;

const ARCH = process.argv[2] === 'arm64' ? 'arm64' : 'x64';
const APP_NAME = 'HongguoTomato';
const DISPLAY_NAME = '红果番茄创作工作台';
const BUNDLE_ID = 'com.hongguo.tomato';

const OUT_BASE = path.join(ROOT, 'dist', `mac-${ARCH}`);
const APP_DIR = path.join(OUT_BASE, 'Electron.app');
const CACHE = path.join(ROOT, '.cache', 'electron-darwin');
const ZIP_NAME = `${DISPLAY_NAME}-${pkg.version}-mac-${ARCH}.zip`;
const OUT_ZIP = path.join(ROOT, 'dist', ZIP_NAME);

function rmrf(p, tries = 8) {
  for (let i = 0; i < tries; i++) {
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
      return;
    } catch (e) {
      if (i === tries - 1) throw e;
      const t = Date.now();
      while (Date.now() - t < 2000) {}
    }
  }
}

// 用 yauzl 解包：普通文件/目录落盘，symlink 条目跳过落盘但记录目标（Windows 无法创建 symlink，
// 且 macOS framework 依赖 symlink，打 zip 时原样写回 symlink 条目即可）。
function extractNoSymlink(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const symlinks = new Map();
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zf) => {
      if (err) return reject(err);
      zf.readEntry();
      zf.on('entry', (entry) => {
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const rel = entry.fileName.replace(/\\/g, '/');
        const abs = path.join(destDir, rel);
        if ((mode & 0o170000) === 0o120000) {
          // symlink：读出目标文本
          zf.openReadStream(entry, (e2, rs) => {
            if (e2) return reject(e2);
            const chunks = [];
            rs.on('data', (c) => chunks.push(c));
            rs.on('end', () => {
              symlinks.set(rel, Buffer.concat(chunks).toString('utf8'));
              zf.readEntry();
            });
            rs.on('error', reject);
          });
          return;
        }
        if (entry.isDirectory || (mode & 0o170000) === 0o040000) {
          fs.mkdirSync(abs, { recursive: true });
          return zf.readEntry();
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return zf.readEntry();
        zf.openReadStream(entry, (e2, rs) => {
          if (e2) return reject(e2);
          const ws = fs.createWriteStream(abs);
          rs.pipe(ws);
          ws.on('close', () => zf.readEntry());
          ws.on('error', reject);
        });
      });
      zf.on('close', () => resolve(symlinks));
      zf.on('error', reject);
    });
  });
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(download(res.headers.location, dest));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' ' + url)); }
      const ws = fs.createWriteStream(dest);
      res.pipe(ws);
      ws.on('finish', () => ws.close(() => resolve(dest)));
      ws.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  const electronZip = path.join(CACHE, `electron-v${ELECTRON_VERSION}-darwin-${ARCH}.zip`);
  fs.mkdirSync(CACHE, { recursive: true });
  if (!fs.existsSync(electronZip) || fs.statSync(electronZip).size < 1024 * 1024) {
    const url = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-darwin-${ARCH}.zip`;
    console.log('下载 Electron darwin/' + ARCH + ' ...');
    await download(url, electronZip);
  }
  console.log('Electron zip:', (fs.statSync(electronZip).size / 1048576).toFixed(1) + 'MB');

  rmrf(OUT_BASE);
  fs.mkdirSync(OUT_BASE, { recursive: true });
  const symlinks = await extractNoSymlink(electronZip, OUT_BASE);
  // 不改名：磁盘上保持 Electron.app，zip 内前缀用 APP_NAME.app，显示名靠 Info.plist
  console.log('解包完成:', APP_DIR, '(symlink 条目:', symlinks.size + ')');

  // app.asar
  const staging = path.join(OUT_BASE, '_app_src');
  rmrf(staging);
  fs.mkdirSync(staging, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(staging, 'package.json'));
  fs.copyFileSync(path.join(ROOT, 'main.js'), path.join(staging, 'main.js'));
  fs.copyFileSync(path.join(ROOT, 'preload.js'), path.join(staging, 'preload.js'));
  fs.mkdirSync(path.join(staging, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src', 'store.js'), path.join(staging, 'src', 'store.js'));
  fs.cpSync(path.join(ROOT, 'src', 'native'), path.join(staging, 'src', 'native'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'dist-react'), path.join(staging, 'dist-react'), { recursive: true });
  const resources = path.join(APP_DIR, 'Contents', 'Resources');
  rmrf(path.join(resources, 'app'));
  await asar.createPackage(staging, path.join(resources, 'app.asar'));
  rmrf(staging);
  console.log('app.asar 完成');

  // sidecar + ffmpeg
  fs.cpSync(path.join(ROOT, 'sidecar-mac', ARCH, 'Tomato-Novel-Downloader'), path.join(resources, 'sidecar', 'Tomato-Novel-Downloader'));
  fs.cpSync(path.join(ROOT, 'build', 'ffmpeg-mac', ARCH, 'ffmpeg'), path.join(resources, 'bin', 'ffmpeg'));
  fs.cpSync(path.join(ROOT, 'build', 'ffmpeg-mac', ARCH, 'ffprobe'), path.join(resources, 'bin', 'ffprobe'));

  // 可执行文件保持原名 Electron（避免 Defender 锁文件导致 rename 失败）
  const macosDir = path.join(APP_DIR, 'Contents', 'MacOS');

  // Info.plist
  const plistPath = path.join(APP_DIR, 'Contents', 'Info.plist');
  let plist = fs.readFileSync(plistPath, 'utf8');
  plist = plist
    .replace(/<key>CFBundleIdentifier<\/key>\s*<string>[^<]*<\/string>/, `<key>CFBundleIdentifier</key>\n        <string>${BUNDLE_ID}</string>`)
    .replace(/<key>CFBundleName<\/key>\s*<string>[^<]*<\/string>/, `<key>CFBundleName</key>\n        <string>${APP_NAME}</string>`)
    .replace(/<key>CFBundleShortVersionString<\/key>\s*<string>[^<]*<\/string>/, `<key>CFBundleShortVersionString</key>\n        <string>${pkg.version}</string>`)
    .replace(/<key>CFBundleVersion<\/key>\s*<string>[^<]*<\/string>/, `<key>CFBundleVersion</key>\n        <string>${pkg.version}</string>`);
  if (!plist.includes('CFBundleDisplayName')) {
    plist = plist.replace('</dict>', `    <key>CFBundleDisplayName</key>\n    <string>${DISPLAY_NAME}</string>\n    <key>NSHighResolutionCapable</key>\n    <true/>\n</dict>`);
  }
  fs.writeFileSync(plistPath, plist);
  console.log('Info.plist 完成');

  // zip（显式 unix mode）
  rmrf(OUT_ZIP);
  const zipfile = new yazl.ZipFile();
  const base = OUT_BASE;
  function walk(dir, rel) {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const relPath = rel ? rel + '/' + name : name;
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        zipfile.addEmptyDirectory(relPath, { mode: 0o40755 });
        walk(abs, relPath);
      } else {
        const isExe =
          relPath.includes('/MacOS/') ||
          relPath.includes('/Resources/bin/') ||
          relPath.includes('/Resources/sidecar/') ||
          relPath.includes('/Frameworks/');
        zipfile.addFile(abs, relPath, { mode: isExe ? 0o100755 : 0o100644 });
      }
    }
  }
  walk(APP_DIR, APP_NAME + '.app');
  for (const [rel, target] of symlinks) {
    const relPath = APP_NAME + '.app' + rel.slice('Electron.app'.length);
    zipfile.addBuffer(Buffer.from(target, 'utf8'), relPath, { mode: 0o120777 });
  }
  await new Promise((resolve, reject) => {
    zipfile.outputStream.pipe(fs.createWriteStream(OUT_ZIP)).on('close', resolve).on('error', reject);
    zipfile.end();
  });
  console.log('完成:', OUT_ZIP, (fs.statSync(OUT_ZIP).size / 1048576).toFixed(1) + 'MB');

  // 在 macOS 上(macOS runner / 真机)额外产出 .dmg 拖拽安装镜像:hdiutil 为系统自带。
  // 用系统 unzip 把刚打好的 zip 解到暂存目录——它按 unix mode 还原权限位并重建 symlink 条目,
  // 得到可启动的 .app;磁盘上直接解包的 Electron.app 缺 framework symlink,不能直接做镜像。
  if (process.platform === 'darwin') {
    const { spawnSync } = require('child_process');
    const stage = OUT_BASE + '_dmg';
    rmrf(stage);
    fs.mkdirSync(stage, { recursive: true });
    let r = spawnSync('unzip', ['-q', OUT_ZIP, '-d', stage]);
    if (r.status !== 0) throw new Error('unzip 解包失败: ' + (r.stderr || '').toString());
    fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
    const OUT_DMG = path.join(ROOT, 'dist', `${DISPLAY_NAME}-${pkg.version}-mac-${ARCH}.dmg`);
    rmrf(OUT_DMG);
    r = spawnSync('hdiutil', ['create', '-volname', DISPLAY_NAME, '-srcfolder', stage, '-ov', '-format', 'UDZO', OUT_DMG]);
    if (r.status !== 0) throw new Error('hdiutil create 失败: ' + (r.stderr || '').toString());
    rmrf(stage);
    console.log('完成:', OUT_DMG, (fs.statSync(OUT_DMG).size / 1048576).toFixed(1) + 'MB');
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
