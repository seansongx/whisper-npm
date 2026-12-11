# whisper-npm

[![@seankit/whisper](https://img.shields.io/npm/v/@seankit/whisper?label=%40seankit%2Fwhisper)](https://www.npmjs.com/package/@seankit/whisper)

Prebuilt [whisper.cpp](https://github.com/ggml-org/whisper.cpp) command-line programs (`whisper-cli` and `whisper-vad-speech-segments`), published to npm as [`@seankit/whisper`](https://www.npmjs.com/package/@seankit/whisper).

```sh
npm install @seankit/whisper
```

```js
import { path, binaries } from '@seankit/whisper'; // absolute path of whisper-cli, and of every program by name
// CommonJS: const { path, binaries } = require('@seankit/whisper');
```

- Only the files for the current platform are installed, through optional dependencies. Windows x64 and Windows arm64 for now.
- `manifest.json` in the main package lists every platform's tarball URLs, size and SHA-256, and every file inside, for desktop apps (Electron, Tauri) that download whisper.cpp at runtime.
- Every tarball is also served by npmmirror, for fast downloads in mainland China.
- Files are unmodified from the upstream build. Models are not included.

Usage details are in the [package README](https://www.npmjs.com/package/@seankit/whisper). The rest of this file documents how the packages are built and released (in Chinese).

---

## 打包与发布说明

把固定版本的 whisper.cpp 官方编译结果重新打包为公用 npm 包，供 Node.js 项目直接安装，也供桌面应用在运行时按清单下载。npmmirror 自动同步后作国内源，npmjs 作备用源，两边是同一个文件。做法和 [ffmpeg-npm](https://github.com/seansongx/ffmpeg-npm) 相同。

## 发布的包

| 包 | 内容 |
| --- | --- |
| `@seankit/whisper` | 主包：导出的 `path` 是本机 `whisper-cli` 的路径，`binaries` 是每个程序的路径（`import` 和 `require` 都可以）；`manifest.json` 列出各平台包的下载地址、大小和 SHA-256 |
| `@seankit/whisper-<平台>` | 单个平台的程序和动态库，都在 `bin/` 下，由主包作为可选依赖引用，npm 只安装当前平台那一个 |

- 目前打包 `win32-x64` 和 `win32-arm64`，各用上游的原生编译结果，npm 按 `os` 和 `cpu` 只装对应的那个。上游还发布 Ubuntu（x64、arm64）的编译结果，没有 macOS 的；这些平台暂时没打包。
- 清单里除了 tarball 的地址、大小和 SHA-256，还有 `binaries`（程序名到包内路径）和 `files`（包内每个文件的大小和 SHA-256）。运行时下载的应用要把 `files` 里的文件解到同一个文件夹，程序从自己所在的文件夹加载动态库。
- 识别模型不在包里。

## 上游来源

当前的 whisper.cpp 版本、npm 包版本，以及各平台上游地址、大小和 SHA-256 都在 [sources.json](sources.json)。

- 上游把编译好的程序挂在构建号下面，不挂在版本标签下面。1.9.6 用的是构建 b5907，它比 `v1.9.6` 标签早一个提交（那个提交只改了构建脚本），确切的提交记在 `sources.json` 和包里的 `BUILDINFO.json`。
- 平台包只取上游压缩包里的 `whisper-cli`、`whisper-vad-speech-segments` 和它们要用的动态库，原样不改；其余的程序（服务端、示例、测试）不打进去。要打进哪些文件写在 `sources.json` 的 `files`，明确不要的动态库写在 `excludeLibraries`。
- 打包时会检查，不满足就停下来：
  - `files` 里每一项都要在上游压缩包里找得到。
  - 打进包的文件按名字用到的动态库，只要上游压缩包里有，就必须也在包里。
  - 上游压缩包里的每个动态库要么在 `files` 里、要么在 `excludeLibraries` 里。ggml 的后端是运行时按文件名在文件夹里找的，从文件内容看不出来，所以升级后上游多出一个动态库时要人来决定。
- Windows 的程序必须有对应架构的微软 Visual C++ 2015-2022 运行库才能运行：x64 要 `vcruntime140.dll`、`vcruntime140_1.dll`、`msvcp140.dll`、`vcomp140.dll`；arm64 要 `vcruntime140.dll`、`msvcp140.dll`。它不是 Windows 自带的，包里和上游压缩包里都没有。
- arm64 的上游压缩包自带 `libomp140.aarch64.dll`（随 Visual C++ 发布的 LLVM OpenMP 运行库，Apache-2.0 加 LLVM 例外），程序要用它，所以原样打进包，并附上它的许可证全文；这个平台包的许可证因此写成 `MIT AND Apache-2.0 WITH LLVM-exception`。这类文件写在 `sources.json` 的 `thirdParty`。缺了的话程序会立刻以 0xC0000135 退出，没有任何输出。
- 每个包附带 whisper.cpp 的许可证全文（MIT）和上游构建信息（`BUILDINFO.json`）。
- tarball 由脚本直接生成（ustar + gzip），条目顺序、时间戳和 gzip 头都固定，在 Windows、macOS、Linux 上打包得到同一个文件。

## 版本号

前两位跟随 whisper.cpp 的主、次版本，第三位是本仓库的修订号，只增不减：首次发布取 `1.9.6`，正好和 whisper.cpp 的版本相同；以后重新打包或跟进 1.9.x 都是加一，所以可能和 whisper.cpp 的第三位对不上。确切的 whisper.cpp 版本记录在清单的 `whisperVersion`。npm 已发布的版本不能覆盖。

## 发布流程

在 GitHub Actions 中发布。发布前先在 Windows x64 和 Windows arm64 的运行器上各打一次包、把对应平台的包装起来、把每个程序真的运行一次，都通过才发布。

1. 首次使用前准备发布凭据，二选一：在 npmjs.com 为 `@seankit` 创建有发布权限的访问令牌，添加为仓库密钥 `NPM_TOKEN`（Settings → Secrets and variables → Actions）；或在 npmjs.com 每个包的设置里把本仓库的 `release.yml` 登记为 Trusted Publisher。后一种要包已经存在才能登记，所以第一次发布只能用令牌或在本机发布。
2. 在 Actions 页面运行 **Release**，先不勾选“发布到 npm”：工作流会跑测试、下载并校验上游文件、生成 tarball、做冒烟测试。运行摘要列出每个包的大小和 SHA-256；清单文件保存为产物 `npm-manifests`。
3. 在 `main` 分支上再次运行 **Release** 并勾选“发布到 npm”：先发平台包、再发主包（已发布的版本自动跳过），附带来源证明；随后让 npmmirror 立即同步，等同步完成后从 npmmirror 和 npmjs 分别下载每个 tarball，核对与 `release.json` 一致，最后给这次提交打上 `v<npm 包版本>` 标签。

每次推送到 `main` 时，**Test** 工作流会在 Windows、macOS 和 Linux 上运行测试。

### 在本机运行

需要 Node.js 22+、curl，以及 bsdtar（Windows 10+ 和 macOS 自带）或 unzip。

- `npm run plan`：查看要下载的上游文件，不联网。
- `npm run pack`：下载并校验上游文件，生成 `dist/*.tgz`、`dist/whisper.manifest.json` 和 `dist/release.json`。
- `npm login` 后 `node scripts/publish.mjs publish`：按顺序发布，发布的就是上一步算过哈希的文件。
- `node scripts/publish.mjs sync` 和 `node scripts/publish.mjs wait-mirror`：让 npmmirror 同步并等待完成。
- `npm run verify`：从 npmmirror 和 npmjs 分别下载每个 tarball 并核对，核对完即删除。

下载缓存在 `.cache/`，中间文件在 `.work/`，输出在 `dist/`，均不提交。

## 升级 whisper.cpp

改 [sources.json](sources.json)：`whisperVersion`、`packageVersion`、`licenseUrl`、`sourceCode`，以及每个平台 `upstream` 里的构建号、提交、地址、大小和 SHA-256。然后 `npm run pack`；上游多了或少了动态库时打包会停下来，按提示调整 `files` 和 `excludeLibraries`。

用到这些包的应用还需要更新内置的下载地址和 SHA-256，从新主包的 `manifest.json` 中取。
