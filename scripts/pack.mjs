#!/usr/bin/env node
// 把 sources.json 中固定版本的上游 whisper.cpp 构建重新打包为 npm 包：
//   @scope/whisper-<platform>  每个平台一个，bin/ 下是识别程序、人声检测程序和它们要用的动态库
//   @scope/whisper             主包，可选依赖各平台包，附带下载清单 manifest.json
//
//   node scripts/pack.mjs plan                      列出上游文件，不联网
//   node scripts/pack.mjs pack   [--platform x]     下载、校验、生成 dist/*.tgz
//   node scripts/pack.mjs verify                    发布后从每个源下载并核对 SHA-256

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile, missingDlls, referencedDlls, selectFiles, tarballName, tarballUrls, undecidedLibraries, writeTarball } from './lib.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = join(root, '.cache');
const workDir = join(root, '.work');
const distDir = join(root, 'dist');
const templatesDir = join(root, 'templates');
const releasePath = join(distDir, 'release.json');
const manifestPath = join(distDir, 'whisper.manifest.json');
const config = JSON.parse(await readFile(join(root, 'sources.json'), 'utf8'));

// ---------- 通用 ----------

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--platform') options.platform = rest[(i += 1)];
    else throw new Error(`未知参数：${rest[i]}`);
  }
  return { command, options };
}

function selectedPlatforms(options) {
  const all = Object.keys(config.platforms);
  if (!options.platform) return all;
  if (!all.includes(options.platform)) throw new Error(`未知平台 ${options.platform}，可选：${all.join('、')}`);
  return [options.platform];
}

const packageName = (platform) => `${config.scope}/${config.tool}${platform ? `-${platform}` : ''}`;
const mib = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
const rel = (file) => relative(process.cwd(), file).replaceAll('\\', '/');
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 失败，退出码 ${result.status}`);
}

async function readJson(file, fallback) {
  return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : fallback;
}

// ---------- 下载与解压 ----------

// 用 curl 下载：遵循系统代理环境变量，支持重试。先写 .part，大小和 SHA-256 都对上才改名。
async function download(url, dest, expected, { force = false } = {}) {
  if (!force && existsSync(dest)) {
    if ((await hashFile(dest)) === expected.sha256) {
      console.log(`  已缓存 ${rel(dest)}`);
      return;
    }
    await rm(dest);
  }
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  await rm(part, { force: true });
  console.log(`  下载 ${url}`);
  run('curl', ['-fL', '--retry', '3', '--retry-delay', '2', '--connect-timeout', '20', '--progress-bar', '-o', part, url]);
  const size = (await stat(part)).size;
  const actual = await hashFile(part);
  if ((expected.size && size !== expected.size) || actual !== expected.sha256) {
    await rm(part);
    throw new Error(`文件不符（${url}）：期望 ${expected.size} 字节 ${expected.sha256}，实际 ${size} 字节 ${actual}`);
  }
  await rename(part, dest);
}

// bsdtar（libarchive）能解 zip。Windows 10+ 自带的 tar.exe 和 macOS 的 tar 都是 bsdtar。
function findBsdtar() {
  const candidates = [process.env.BSDTAR, 'bsdtar'];
  if (process.platform === 'win32') candidates.push(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'));
  if (process.platform === 'darwin') candidates.push('/usr/bin/tar');
  for (const candidate of candidates.filter(Boolean)) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0 && /bsdtar/.test(probe.stdout)) return candidate;
  }
  return null;
}

async function extract(archive, dest) {
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  const bsdtar = findBsdtar();
  if (bsdtar) return run(bsdtar, ['-xf', archive, '-C', dest]);
  if (archive.endsWith('.zip')) return run('unzip', ['-q', archive, '-d', dest]);
  throw new Error('找不到解压工具：请安装 bsdtar（libarchive）或 unzip');
}

// 许可证全文从 whisper.cpp 对应版本的标签下载，确认是 MIT 才用。
async function licenseText() {
  const dest = join(cacheDir, 'licenses', `whisper.cpp-${config.whisperVersion}-LICENSE`);
  if (!existsSync(dest)) {
    await mkdir(dirname(dest), { recursive: true });
    run('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '-o', dest, config.licenseUrl]);
  }
  const text = await readFile(dest, 'utf8');
  if (config.license !== 'MIT' || !/^MIT License/m.test(text)) {
    await rm(dest);
    throw new Error(`${config.licenseUrl} 不是 MIT 许可证，请核对后更新 sources.json`);
  }
  return dest;
}

// 上游压缩包里带的、不属于 whisper.cpp 的文件（比如编译器的运行库）：把它的许可证全文也放进包里。
async function thirdPartyLicense(item) {
  const dest = join(cacheDir, 'licenses', `${config.whisperVersion}-${item.licenseFile}`);
  if (!existsSync(dest)) {
    await mkdir(dirname(dest), { recursive: true });
    run('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '-o', dest, item.licenseUrl]);
  }
  if (!(await readFile(dest, 'utf8')).includes(item.licenseMarker)) {
    await rm(dest);
    throw new Error(`${item.licenseUrl} 里没有找到“${item.licenseMarker}”，请核对后更新 sources.json`);
  }
  return dest;
}

async function packTarball(files, name) {
  const file = join(distDir, tarballName(name, config.packageVersion));
  const info = await writeTarball(files, file);
  console.log(`  生成 ${rel(file)}（${mib(info.size)}）`);
  return { package: name, version: config.packageVersion, file: basename(file), ...info, urls: tarballUrls(config.registries, name, config.packageVersion) };
}

function packageJson(fields) {
  const base = { ...fields };
  if (config.repository) {
    base.homepage = `${config.repository}#readme`;
    base.bugs = { url: `${config.repository}/issues` };
    base.repository = { type: 'git', url: `git+${config.repository}.git` };
  }
  base.publishConfig = { access: 'public' };
  return json(base);
}

// ---------- 平台包 ----------

function platformReadme(platform, name, spec, files) {
  const { upstream } = spec;
  const license = spec.license ?? config.license;
  const thirdParty = (spec.thirdParty ?? []).map((item) => `- \`bin/${item.file}\`: ${item.name}; ${item.license}, see ${item.licenseFile}\n`).join('');
  const main = packageName();
  return `# ${name}

whisper.cpp ${config.whisperVersion} command-line programs for \`${platform}\`. Install [${main}](https://www.npmjs.com/package/${main}) instead of this package; it selects the right platform automatically.

- Files: ${files.map((file) => `\`${file.path}\``).join(', ')}; unmodified from the upstream build. Keep them in one directory, the programs load the libraries next to them.
- Upstream: ${upstream.provider} build ${upstream.build}${upstream.commit ? ` (commit ${upstream.commit})` : ''}, ${upstream.url}
- Upstream SHA-256: \`${upstream.sha256}\`
- Build information: ${upstream.buildInfo}
- License: whisper.cpp is ${config.license}, see LICENSE${thirdParty ? `; this package as a whole is ${license}` : ''}
${thirdParty}- whisper.cpp source code: ${config.sourceCode}
`;
}

async function packPlatform(platform) {
  const spec = config.platforms[platform];
  const { upstream } = spec;
  const name = packageName(platform);
  console.log(`\n[${name}@${config.packageVersion}]`);

  const archive = join(cacheDir, upstream.sha256.slice(0, 12), basename(new URL(upstream.url).pathname));
  await download(upstream.url, archive, upstream);

  const extractDir = join(workDir, `extract-${platform}`);
  console.log(`  解压 ${rel(archive)}`);
  await extract(archive, extractDir);
  const sourceDir = join(extractDir, ...spec.root.split('/').filter(Boolean));
  const available = (await readdir(sourceDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const selected = selectFiles(available, spec.files);

  const programs = Object.values(spec.binaries);
  const notPacked = programs.filter((file) => !selected.includes(file));
  if (notPacked.length) throw new Error(`binaries 里的 ${notPacked.join('、')} 不在 files 选出的文件里`);

  const excluded = spec.excludeLibraries ?? [];
  const both = excluded.filter((file) => selected.some((name) => name.toLowerCase() === file.toLowerCase()));
  if (both.length) throw new Error(`${both.join('、')} 同时出现在 files 和 excludeLibraries 里`);
  const undecided = undecidedLibraries(available, selected, excluded);
  if (undecided.length) throw new Error(`上游压缩包里的 ${undecided.join('、')} 既不在 files 里，也不在 excludeLibraries 里，请决定要不要打进包`);

  // 打进包的文件用到的动态库，上游压缩包里有的都得一起打进去，否则装出来起不来。
  const references = {};
  for (const file of selected) references[file] = referencedDlls((await readFile(join(sourceDir, file))).toString('latin1'));
  const missing = missingDlls(references, available, selected);
  if (missing.length) throw new Error(`files 少了被用到的动态库：${missing.join('、')}`);
  console.log(`  选出 ${selected.length} 个文件（上游共 ${available.length} 个），按名字引用的动态库都在，其余动态库都已写明不要`);

  const pkgDir = join(workDir, platform);
  await rm(pkgDir, { recursive: true, force: true });
  await mkdir(join(pkgDir, 'bin'), { recursive: true });
  const packed = [];
  for (const file of selected) {
    const path = `bin/${file}`;
    await copyFile(join(sourceDir, file), join(pkgDir, path));
    packed.push({ path, size: (await stat(join(pkgDir, path))).size, sha256: await hashFile(join(pkgDir, path)) });
  }
  await copyFile(await licenseText(), join(pkgDir, 'LICENSE'));
  const license = spec.license ?? config.license;
  const thirdParty = spec.thirdParty ?? [];
  for (const item of thirdParty) {
    if (!selected.includes(item.file)) throw new Error(`thirdParty 里的 ${item.file} 不在 files 选出的文件里`);
    await writeFile(join(pkgDir, item.licenseFile), (await readFile(await thirdPartyLicense(item), 'utf8')).replace(/\r\n/g, '\n'));
  }

  const binaries = Object.fromEntries(Object.entries(spec.binaries).map(([key, file]) => [key, `bin/${file}`]));
  const cli = packed.find((file) => file.path === binaries['whisper-cli']);
  if (!cli) throw new Error(`${platform} 的 binaries 里没有 whisper-cli`);

  await writeFile(
    join(pkgDir, 'package.json'),
    packageJson({
      name,
      version: config.packageVersion,
      description: `Platform package of ${packageName()}: whisper.cpp ${config.whisperVersion} command-line programs for ${platform}. Install ${packageName()} instead.`,
      license,
      os: [spec.os],
      cpu: spec.cpu,
      preferUnplugged: true,
    }),
  );
  await writeFile(
    join(pkgDir, 'BUILDINFO.json'),
    json({ tool: config.tool, whisperVersion: config.whisperVersion, platform, license, upstream, binaries, files: packed, thirdParty, sourceCode: config.sourceCode }),
  );
  await writeFile(join(pkgDir, 'README.md'), platformReadme(platform, name, spec, packed));

  const files = ['package.json', 'BUILDINFO.json', 'LICENSE', 'README.md', ...thirdParty.map((item) => item.licenseFile)].map((path) => ({ path, source: join(pkgDir, path), mode: 0o644 }));
  for (const file of packed) files.push({ path: file.path, source: join(pkgDir, file.path), mode: 0o755 });
  const tarball = await packTarball(files, name);
  await rm(extractDir, { recursive: true, force: true });

  return {
    release: { ...tarball, kind: 'platform', tool: config.tool, platform },
    entry: {
      package: name,
      version: config.packageVersion,
      file: tarball.file,
      size: tarball.size,
      sha256: tarball.sha256,
      integrity: tarball.integrity,
      binary: cli.path,
      binarySha256: cli.sha256,
      binarySize: cli.size,
      binaries,
      files: packed,
      license,
      rustTargets: spec.rustTargets,
      urls: tarball.urls,
    },
  };
}

// ---------- 主包 ----------

function mainReadme(manifest) {
  const name = packageName();
  const rows = Object.entries(manifest.platforms)
    .map(([platform, entry]) => `| \`${platform}\` | [\`${entry.package}\`](https://www.npmjs.com/package/${entry.package}) | ${mib(entry.size)} |`)
    .concat(Object.entries(manifest.aliases).map(([alias, target]) => `| \`${alias}\` | uses \`${target}\` through x64 emulation | — |`))
    .join('\n');
  const programs = [...new Set(Object.values(manifest.platforms).flatMap((entry) => Object.keys(entry.binaries)))];
  return `# ${name}

Prebuilt [whisper.cpp](https://github.com/ggml-org/whisper.cpp) ${config.whisperVersion} command-line programs, distributed through npm: ${programs.map((program) => `\`${program}\``).join(' and ')}, with the libraries they load.

- **Only your platform is downloaded**: each platform lives in its own package, installed through optional dependencies.
- **Built for runtime downloads**: \`manifest.json\` lists every platform's tarball URLs, size and SHA-256, and the size and SHA-256 of every file inside, so Electron, Tauri and other desktop apps can fetch and verify whisper.cpp on first launch instead of bundling it.
- **Fast in mainland China**: every tarball is also served by [npmmirror](https://npmmirror.com) with identical content.
- **Unmodified upstream binaries**: each platform package records where its files came from. Only the files the two programs need are included; the rest of the upstream archive (server, examples, tests) is left out.
- **Models are not included**: download a \`ggml-*.bin\` model separately, for example from [ggerganov/whisper.cpp on Hugging Face](https://huggingface.co/ggerganov/whisper.cpp).

## Install

\`\`\`sh
npm install ${name}
\`\`\`

## Use from Node.js

\`\`\`js
import { execFileSync } from 'node:child_process';
import { path, binaries } from '${name}';
// CommonJS: const { path, binaries } = require('${name}');

execFileSync(path, ['-m', 'ggml-base.bin', '-f', 'audio.wav', '-oj']);
binaries['whisper-vad-speech-segments']; // the voice activity detection program
\`\`\`

\`path\` is the absolute path of \`whisper-cli\`, and \`binaries\` maps every program name to its path. \`path\` is \`null\` and \`binaries\` is empty on unsupported platforms or when optional dependencies were skipped (for example \`npm install --omit=optional\`). \`version\` gives the whisper.cpp version, and \`platformKey()\` the manifest key for the current platform. TypeScript types are included.

In Electron, unpack the platform package from the asar archive (for example \`asarUnpack: ["node_modules/${name}-*/**"]\` in electron-builder) and replace \`app.asar\` with \`app.asar.unpacked\` in the path.

## Download at runtime

\`\`\`js
import { manifest, platformKey } from '${name}';

const entry = manifest.platforms[platformKey()]; // platformKey() is null on unsupported platforms

entry.urls;     // tarball URLs, npmmirror first, then npmjs; all serve the same file
entry.sha256;   // verify the downloaded tarball before extracting
entry.files;    // every file to extract: path inside the package, size and SHA-256
entry.binaries; // program name to its path inside the package
\`\`\`

Inside the tarball every path is under \`package/\`. Extract all of \`entry.files\` into one directory: the programs load the libraries from the directory they are in. The same manifest can be read without loading the package, as \`${name}/manifest.json\`; there, look up \`\${process.platform}-\${process.arch}\` in \`manifest.aliases\` first.

## Platforms

| Platform | Package | Tarball |
| --- | --- | --- |
${rows}

The Windows builds require the Microsoft Visual C++ 2015-2022 Redistributable for the same architecture: on x64 \`vcruntime140.dll\`, \`vcruntime140_1.dll\`, \`msvcp140.dll\` and \`vcomp140.dll\`; on arm64 \`vcruntime140.dll\` and \`msvcp140.dll\` (the OpenMP runtime the arm64 build uses is included, as in the upstream archive). The redistributable is not part of Windows and not included here or in the upstream archive. Without it the programs exit at once with code 0xC0000135 (3221225781) and print nothing, so apps that download whisper.cpp at runtime should check for that exit code and point users to the [Visual C++ Redistributable](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist).

## Versioning

The first two parts of the npm version follow the whisper.cpp major and minor version; the third part increases with every release of these packages, including repackaging the same whisper.cpp version, so it can differ from the whisper.cpp patch version. The exact whisper.cpp version is in \`version\` and in \`manifest.json\`. Upstream attaches its prebuilt programs to numbered builds, not to version tags: each platform package records the build and commit it was taken from in \`BUILDINFO.json\`.

## License

whisper.cpp is ${config.license} licensed. Each platform package contains the license text and the upstream build details; where the upstream archive bundles a runtime library from another project, the platform package says so in its \`license\` field and includes that license too. Packaging scripts: ${config.repository ?? 'see the repository'}
`;
}

async function packMain(manifest) {
  const name = packageName();
  console.log(`\n[${name}@${config.packageVersion}]`);

  const pkgDir = join(workDir, 'main');
  await rm(pkgDir, { recursive: true, force: true });
  await mkdir(pkgDir, { recursive: true });
  // 模板统一成 LF 再打包：Windows 上检出可能是 CRLF，不统一的话同一份代码在不同系统上打出的包不一样。
  for (const file of ['index.js', 'index.mjs', 'index.d.ts']) {
    await writeFile(join(pkgDir, file), (await readFile(join(templatesDir, file), 'utf8')).replace(/\r\n/g, '\n'));
  }
  await copyFile(await licenseText(), join(pkgDir, 'LICENSE'));
  await writeFile(join(pkgDir, 'manifest.json'), json(manifest));
  await writeFile(join(pkgDir, 'README.md'), mainReadme(manifest));
  await writeFile(
    join(pkgDir, 'package.json'),
    packageJson({
      name,
      version: config.packageVersion,
      description: `Prebuilt whisper.cpp ${config.whisperVersion} command-line programs (whisper-cli and voice activity detection), installed per platform, with a SHA-256 download manifest and npmmirror support`,
      license: config.license,
      keywords: ['whisper', 'whisper.cpp', 'whisper-cpp', 'whisper-cli', 'speech-to-text', 'speech-recognition', 'vad', 'binary', 'binaries', 'prebuilt', 'windows', 'arm64', 'electron', 'tauri', 'npmmirror'],
      main: 'index.js',
      types: 'index.d.ts',
      exports: {
        '.': { types: './index.d.ts', import: './index.mjs', require: './index.js' },
        './manifest.json': './manifest.json',
        './package.json': './package.json',
      },
      engines: { node: '>=18' },
      optionalDependencies: Object.fromEntries(Object.values(manifest.platforms).map((entry) => [entry.package, entry.version])),
    }),
  );

  const files = ['package.json', 'index.js', 'index.mjs', 'index.d.ts', 'manifest.json', 'README.md', 'LICENSE'].map((path) => ({
    path,
    source: join(pkgDir, path),
    mode: 0o644,
  }));
  return { ...(await packTarball(files, name)), kind: 'main', tool: config.tool };
}

// ---------- 命令 ----------

async function commandPack(options) {
  const release = await readJson(releasePath, { packageVersion: config.packageVersion, tarballs: [] });
  if (release.packageVersion !== config.packageVersion) Object.assign(release, { packageVersion: config.packageVersion, tarballs: [] });
  const record = (item) => {
    release.tarballs = release.tarballs.filter((existing) => existing.package !== item.package).concat(item);
  };

  // 顶层字段每次都从 sources.json 取，只沿用上次打好的平台：改了别名或版本说明后重新打包不会留下旧值。
  const saved = await readJson(manifestPath, null);
  const manifest = {
    tool: config.tool,
    whisperVersion: config.whisperVersion,
    packageVersion: config.packageVersion,
    aliases: config.aliases,
    platforms: saved?.packageVersion === config.packageVersion ? { ...saved.platforms } : {},
  };

  for (const platform of selectedPlatforms(options)) {
    const { release: item, entry } = await packPlatform(platform);
    manifest.platforms[platform] = entry;
    record(item);
  }
  manifest.platforms = Object.fromEntries(
    Object.keys(config.platforms)
      .filter((platform) => manifest.platforms[platform])
      .map((platform) => [platform, manifest.platforms[platform]]),
  );
  await mkdir(distDir, { recursive: true });
  await writeFile(manifestPath, json(manifest));

  // sources.json 里已经删掉的平台、以及这次没法重新生成的主包，不留在发布清单里。
  const current = new Set(Object.keys(config.platforms).map((platform) => packageName(platform)));
  release.tarballs = release.tarballs.filter((item) => item.kind === 'platform' && current.has(item.package));

  const missing = Object.keys(config.platforms).filter((platform) => !manifest.platforms[platform]);
  if (missing.length) console.log(`\n${packageName()} 主包暂不生成，还缺平台：${missing.join('、')}`);
  else record(await packMain(manifest));

  release.tarballs.sort((a, b) => (a.kind === b.kind ? a.package.localeCompare(b.package) : a.kind === 'platform' ? -1 : 1));
  await writeFile(releasePath, json(release));

  console.log(`\n清单：${rel(releasePath)}`);
  console.log('\n发布（先 npm login；按顺序先发平台包、再发主包，已发布的跳过）：');
  console.log('  node scripts/publish.mjs publish');
  console.log('\n发布后让 npmmirror 立即同步并等待完成：');
  console.log('  node scripts/publish.mjs sync && node scripts/publish.mjs wait-mirror');
  console.log('\n同步后核对两个源：');
  console.log('  npm run verify');
}

async function commandVerify() {
  const release = await readJson(releasePath, null);
  if (!release) throw new Error(`找不到 ${rel(releasePath)}，请先运行 pack`);
  let failed = 0;
  for (const item of release.tarballs) {
    console.log(`\n[${item.package}@${item.version}]`);
    for (const [index, url] of item.urls.entries()) {
      // 核对完就删除，不在缓存里留一份全部 tarball。
      const dest = join(cacheDir, 'verify', `${index}-${item.file}`);
      try {
        await download(url, dest, item, { force: true });
        console.log(`  一致 ${url}`);
      } catch (error) {
        failed += 1;
        console.error(`  失败 ${url}\n    ${error.message}`);
      } finally {
        await rm(dest, { force: true });
        await rm(`${dest}.part`, { force: true });
      }
    }
  }
  if (failed) throw new Error(`${failed} 个地址未通过核对`);
  console.log('\n所有源的文件与清单一致。');
}

function commandPlan(options) {
  console.log(`whisper.cpp ${config.whisperVersion}，npm 包版本 ${config.packageVersion}`);
  console.log(`\n${packageName()}`);
  let total = 0;
  for (const platform of selectedPlatforms(options)) {
    const { upstream, files } = config.platforms[platform];
    total += upstream.size;
    console.log(`  ${packageName(platform)}  ← ${upstream.provider} ${upstream.build}  ${upstream.url}（${mib(upstream.size)}）`);
    console.log(`    取其中：${files.join('、')}`);
  }
  console.log(`\n需下载共 ${mib(total)}`);
}

try {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === 'plan') commandPlan(options);
  else if (command === 'pack') await commandPack(options);
  else if (command === 'verify') await commandVerify();
  else console.log('用法：node scripts/pack.mjs <plan|pack|verify> [--platform <平台>]');
} catch (error) {
  console.error(`\n错误：${error.message}`);
  process.exitCode = 1;
}
