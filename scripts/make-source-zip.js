/**
 * make-source-zip.js — 打源码交接包(排除依赖与构建产物,保留 sidecar/ffmpeg 二进制资产)
 * 用法:node scripts/make-source-zip.js
 * 产物:dist/<显示名>-源码-<版本>.zip
 */
const fs = require('fs');
const path = require('path');
const yazl = require('yazl');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const DISPLAY_NAME = '红果番茄创作工作台';
const ROOT_PREFIX = `${DISPLAY_NAME}-源码-${pkg.version}`;
const OUT_DIR = path.join(ROOT, 'dist');
const OUT_ZIP = path.join(OUT_DIR, `${DISPLAY_NAME}-源码-${pkg.version}.zip`);

const EXCLUDE_DIRS = new Set(['node_modules', 'dist', 'dist-react', '.cache', '.eb-cache', '7630145695126670360']);
const EXCLUDE_FILES = new Set(['dev.log']);

function walk(dir, rel, zipfile) {
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name);
    const relPath = rel ? rel + '/' + name : name;
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) {
      if (!rel && EXCLUDE_DIRS.has(name)) continue;
      zipfile.addEmptyDirectory(ROOT_PREFIX + '/' + relPath, { mode: 0o40755 });
      walk(abs, relPath, zipfile);
    } else {
      if (!rel && EXCLUDE_FILES.has(name)) continue;
      zipfile.addFile(abs, ROOT_PREFIX + '/' + relPath, { mode: 0o100644 });
    }
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (fs.existsSync(OUT_ZIP)) fs.rmSync(OUT_ZIP);
  const zipfile = new yazl.ZipFile();
  walk(ROOT, '', zipfile);
  await new Promise((resolve, reject) => {
    zipfile.outputStream.pipe(fs.createWriteStream(OUT_ZIP)).on('close', resolve).on('error', reject);
    zipfile.end();
  });
  console.log('完成:', OUT_ZIP, (fs.statSync(OUT_ZIP).size / 1048576).toFixed(1) + 'MB');
}

main().catch((e) => { console.error(e); process.exit(1); });
