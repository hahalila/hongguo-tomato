/**
 * fetch-mac-assets.js —— 下载 mac 打包所需的外部二进制(不进 git,按 SHA256 锁定)
 *
 *   - sidecar-mac/<arch>/Tomato-Novel-Downloader   番茄下载器(Tomato-Novel-Downloader 官方 release)
 *   - build/ffmpeg-mac/<arch>/{ffmpeg,ffprobe}      ffmpeg.martin-riedl.de mac 静态构建(签名版)
 *
 * 本地已存在且哈希匹配则跳过;不匹配或缺失则下载并校验。ffmpeg 按站点日期目录锁定具体构建
 * (ffmpeg 9.1,见 FFMPEG_RELEASE),升级时换日期目录并更新哈希。
 * CI(macOS runner)与本脚本共用,保证两端产物一致。
 *
 * 用法:
 *   node scripts/fetch-mac-assets.js            # 补齐缺失
 *   node scripts/fetch-mac-assets.js sidecar    # 只处理路径含 sidecar 的条目(强制重下)
 * 上游版本升级时:更新本文件 SHA256 常量,并同步 交接说明.md 的哈希表。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const yauzl = require('yauzl');

const ROOT = path.resolve(__dirname, '..');
const SIDECAR_VERSION = 'v2.5.2';

// 按日期目录锁定的具体构建(长期可下载、内容不变);
// redirect/latest/macos/<arch>/<channel>/<name>.zip 会随上游发新版漂移,勿用于 pin
function riedlDated(arch, dir, name) {
  return `https://ffmpeg.martin-riedl.de/download/macos/${arch}/${dir}/${name}.zip`;
}
const FFMPEG_RELEASE = { arm64: '1795207104_9.1', amd64: '1795212433_9.1' }; // ffmpeg 9.1(2026-11-20 构建,站点已签名)

const ASSETS = [
  {
    out: 'sidecar-mac/arm64/Tomato-Novel-Downloader',
    urls: [`https://github.com/zhongbai2333/Tomato-Novel-Downloader/releases/download/${SIDECAR_VERSION}/TomatoNovelDownloader-macOS_arm64-${SIDECAR_VERSION}`],
    sha256: 'a371d2b35f9eb6d1115257875b0ca482888fec3b0a346224753f3561b6ca4acf',
  },
  {
    out: 'sidecar-mac/x64/Tomato-Novel-Downloader',
    urls: [`https://github.com/zhongbai2333/Tomato-Novel-Downloader/releases/download/${SIDECAR_VERSION}/TomatoNovelDownloader-macOS_amd64-${SIDECAR_VERSION}`],
    sha256: '7fecba80802ff9d245566d77f6b8e27cd2bb5827049a96a1f4c06071a453e7de',
  },
  {
    out: 'build/ffmpeg-mac/arm64/ffmpeg', member: 'ffmpeg',
    urls: [riedlDated('arm64', FFMPEG_RELEASE.arm64, 'ffmpeg')],
    sha256: 'bc18dd239c4e699e080f0d92d3707004a160da54e12f8d4946e4145080143d40',
  },
  {
    out: 'build/ffmpeg-mac/arm64/ffprobe', member: 'ffprobe',
    urls: [riedlDated('arm64', FFMPEG_RELEASE.arm64, 'ffprobe')],
    sha256: '9f0f5582b5d59c26279309b71fa8d7e2cec23910a2dfb0212e6724f2e18a521d',
  },
  {
    out: 'build/ffmpeg-mac/x64/ffmpeg', member: 'ffmpeg',
    urls: [riedlDated('amd64', FFMPEG_RELEASE.amd64, 'ffmpeg')],
    sha256: '1d6e304464619a50c36dfc9a6a2f08bc124cef7f7901fa66158b9d5df1da9be2',
  },
  {
    out: 'build/ffmpeg-mac/x64/ffprobe', member: 'ffprobe',
    urls: [riedlDated('amd64', FFMPEG_RELEASE.amd64, 'ffprobe')],
    sha256: '08628babfba2b69c83f5071586d75207feb698594304e4bee0c5c134a258f1d1',
  },
];

function download(url, dest) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).href, dest));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' ' + url)); }
      const ws = fs.createWriteStream(dest);
      res.pipe(ws);
      ws.on('finish', () => ws.close(() => resolve(dest)));
      ws.on('error', reject);
    }).on('error', reject);
  });
}

// 从 zip 里挑出 basename === member 的条目落盘
function extractMember(zipPath, member, dest) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zf) => {
      if (err) return reject(err);
      zf.readEntry();
      zf.on('entry', (entry) => {
        if (entry.fileName.replace(/\\/g, '/').split('/').pop() !== member) return zf.readEntry();
        zf.openReadStream(entry, (e2, rs) => {
          if (e2) return reject(e2);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const ws = fs.createWriteStream(dest);
          rs.pipe(ws);
          ws.on('close', () => resolve());
          ws.on('error', reject);
        });
      });
      zf.on('close', () => resolve());
      zf.on('error', reject);
    });
  });
}

const sha256 = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

async function fetchOne(asset) {
  const dest = path.join(ROOT, asset.out);
  if (!asset.force && fs.existsSync(dest) && (await sha256(dest)) === asset.sha256) {
    console.log('跳过(哈希一致):', asset.out);
    return;
  }
  let lastError;
  for (const url of asset.urls) {
    const tmp = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'hgmac-')), path.basename(url));
    try {
      console.log('下载:', url);
      await download(url, tmp);
      if (asset.member) await extractMember(tmp, asset.member, dest);
      else { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(tmp, dest); }
      const got = await sha256(dest);
      if (got !== asset.sha256) { lastError = new Error(`${asset.out} 哈希不符\n  期望 ${asset.sha256}\n  实际 ${got}\n  (上游可能升级了版本,请核对后更新本文件与 交接说明.md 的哈希)`); continue; }
      fs.chmodSync(dest, 0o755);
      console.log('完成:', asset.out);
      return;
    } catch (e) { lastError = e; } finally { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); }
  }
  throw lastError;
}

async function main() {
  const filter = process.argv[2];
  let failed = false;
  for (const asset of ASSETS) {
    if (filter && !asset.out.includes(filter)) continue;
    asset.force = Boolean(filter); // 指定过滤词时视为强制重下
    try { await fetchOne(asset); } catch (e) { console.error('失败:', asset.out, '\n ', e.message); failed = true; }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
