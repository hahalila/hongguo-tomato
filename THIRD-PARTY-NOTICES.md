# 第三方组件许可说明

本软件（红果短剧下载器）使用了以下第三方组件。各组件的版权归其各自作者所有，
本软件对这些组件的使用均遵循其原始许可证。

---

## 运行时依赖

| 组件 | 版本 | 许可证 | 项目地址 |
|---|---|---|---|
| Electron | 28.3.3 | MIT | https://github.com/electron/electron |
| React | 18.3.1 | MIT | https://github.com/facebook/react |
| React DOM | 18.3.1 | MIT | https://github.com/facebook/react |
| axios | ^1.13.2 | MIT | https://github.com/axios/axios |

Electron 打包产物中已包含 Chromium 与 Node.js 的许可声明：

- `LICENSE.electron.txt`
- `LICENSES.chromium.html`

---

## 内置可执行程序

### FFmpeg（GPLv3）

| 项 | 说明 |
|---|---|
| 文件 | `resources/bin/ffmpeg.exe`、`resources/bin/ffprobe.exe` |
| 版本 | FFmpeg 7.1-essentials_build |
| 来源 | https://www.gyan.dev/ffmpeg/builds/ |
| 构建参数 | 含 `--enable-gpl --enable-version3 --enable-libx264 --enable-libx265` |
| **许可证** | **GNU General Public License v3.0** |
| 源码 | https://ffmpeg.org/download.html · https://github.com/FFmpeg/FFmpeg |

用途：为「一键合并」提供分片拼接，为「兼容模式」提供格式转码
（解决部分电脑无法硬件解码 HEVC 导致的「黑屏有声」）。

随软件分发的许可证全文位于 `resources/bin/`：

- `COPYING.GPLv3` —— GPLv3 全文（本构建适用的主许可证）
- `COPYING.GPLv2` —— GPLv2 全文
- `COPYING.LGPLv2.1` —— LGPLv2.1 全文
- `LICENSE.md` —— FFmpeg 官方许可证说明
- `FFMPEG-NOTICE.txt` —— 本项目的补充说明与源码获取方式

FFmpeg 是独立的第三方程序，本软件仅通过命令行调用其公开接口，未修改其源码。

---

## 移植源码

### jackotom/hongguo-drama（GPL-3.0）

| 项 | 说明 |
|---|---|
| 文件 | `src/native/app-source.js`、`src/native/sm3.js`、`src/native/download-quality.js` |
| 来源 | https://github.com/jackotom/hongguo-drama |
| **许可证** | **GNU General Public License v3.0** |
| 用途 | 红果 App 签名接口（x-gorgon / x-medusa / x-helios 等）与 spade 密钥派生、URL 解密 |

该项目的签名与 spade 算法又改编自 `woshishiq1/drpys`（commit 22261ad）
并经 `N3urda/hongguoTV`（commit eea73e6）中转，出处声明保留在
`src/native/app-source.js` 文件头。本软件整体同为 GPL-3.0，许可兼容。

#### v5 播放签名栈（2026-12-19 vendor，jackotom/hongguo-drama v10.0.2）

2026-12-19 上游对播放链路启用设备指纹风控后，按 v10.0.2 原样引入以下模块
（vendor 为 `src/native/` 下同名文件，其中 `app-source.js` 改名 `app-playback.js`）：
`app-playback.js`、`playback-v5.js`、`playback-signature.js`、`playback-device.js`、
`source-policy.js`、`sdk-playback.js`、`child-env.js`、`request-signal.js`、
`cover-url.js`、`download-quality.js`、`quality-options.json`。

其内部算法出处（声明保留在各文件头）：

- `playback-v5.js`（v5 Medusa/Helios/AesV3 载体）：改编自 `N3urda/hongguoTV`
  commit 18c37c2 的 Signer.kt / AesV3.kt / V5Constants.kt（原始为 drpys 22261ad）；
- `playback-signature.js`（551 Argus/Ladon）：改编自 `N3urda/hongguoTV`
  commit 7444bb01 的 Argus.kt（上游署名 ch6vip/fqapp，GPL-3.0-only）；
- `playback-device.js`（匿名设备注册）：改编自 `tsukiyo-zero/hongguoTV`
  commit 38893185 的 DeviceRegister.kt（再上溯 `charlie901208/HGTV`，GPL-3.0-only）。

---

## 开发依赖

构建期使用以下工具（不随软件分发）：

| 组件 | 许可证 |
|---|---|
| Vite | MIT |
| electron-builder | MIT |
| @vitejs/plugin-react | MIT |
| concurrently | MIT |
| wait-on | MIT |

---

## 本软件自身

本软件基于上游项目二次开发，整体以 **GNU General Public License v3.0** 发布，
详见仓库根目录的 `LICENSE` 与 `NOTICE`。
