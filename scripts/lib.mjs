// 打包用的工具函数，单独放置以便测试。生成 tarball 的部分和 seansongx/ffmpeg-npm 的相同。

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, constants as zlibConstants } from 'node:zlib';

// 与 npm pack 相同的固定时间戳，保证同样的输入得到同样的 tarball。
export const TAR_MTIME = Math.floor(Date.parse('1985-10-26T08:15:00Z') / 1000);

export async function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

export const tarballName = (name, version) => `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

export function tarballUrls(registries, name, version) {
  const bare = name.split('/').pop();
  return registries.map((registry) => `${registry.replace(/\/$/, '')}/${name}/-/${bare}-${version}.tgz`);
}

// ---------- 从上游压缩包里挑文件 ----------

// 按 sources.json 里的 files 从上游压缩包的文件名里挑出要打进包的文件。
// 模式里的 * 匹配任意一段文件名（不跨目录）；每个模式至少要匹配到一个文件，升级后上游改了名能马上发现。
export function selectFiles(available, patterns) {
  const selected = new Set();
  for (const pattern of patterns) {
    const regex = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
    const matches = available.filter((name) => regex.test(name));
    if (!matches.length) throw new Error(`上游压缩包里没有匹配 ${pattern} 的文件`);
    for (const name of matches) selected.add(name);
  }
  // 按码点排序，在哪台机器上打包顺序都一样。
  return [...selected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// 从可执行文件或 DLL 的内容里找出它提到的 DLL 文件名（小写），不解析 PE 结构、不运行它。
// 导入表里的名字是 ASCII 字符串，所以按文本找就够了；多找出来的名字只会和上游文件名对不上，不影响判断。
export function referencedDlls(text) {
  return [...new Set([...text.matchAll(/[A-Za-z0-9_.+-]+\.dll/gi)].map((match) => match[0].toLowerCase()))].sort();
}

// 上游压缩包里既没打进包、也没写明不要的动态库。有些库是程序运行时按文件名规律在自己的文件夹里找的（ggml 的各个后端），
// 从文件内容里看不出来，所以要求上游的每个动态库都表过态：升级后上游多了一个，打包会停下来等人决定。
export function undecidedLibraries(available, selected, excluded) {
  const decided = new Set([...selected, ...excluded].map((name) => name.toLowerCase()));
  return available.filter((name) => /\.(dll|so|dylib)(\.[0-9.]+)?$/i.test(name) && !decided.has(name.toLowerCase())).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// 打进包的文件提到了、上游压缩包里也有、却没被打进包的 DLL。有就说明 files 列少了，装出来会缺文件起不来。
export function missingDlls(references, available, selected) {
  const have = new Set(selected.map((name) => name.toLowerCase()));
  const upstream = new Map(available.map((name) => [name.toLowerCase(), name]));
  const missing = new Set();
  for (const names of Object.values(references)) {
    for (const name of names) if (upstream.has(name) && !have.has(name)) missing.add(upstream.get(name));
  }
  return [...missing].sort();
}

// ---------- tarball ----------

export function tarHeader(name, size, mode) {
  const header = Buffer.alloc(512);
  const put = (value, offset, length) => header.write(value, offset, length, 'ascii');
  const octal = (value, length) => `${value.toString(8).padStart(length - 1, '0')}\0`;
  if (Buffer.byteLength(name) > 100) throw new Error(`路径过长：${name}`);
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(TAR_MTIME, 12), 136, 12);
  put('        ', 148, 8);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

async function* tarStream(files) {
  for (const file of files) {
    const { size } = await stat(file.source);
    yield tarHeader(`package/${file.path}`, size, file.mode);
    for await (const chunk of createReadStream(file.source)) yield chunk;
    if (size % 512) yield Buffer.alloc(512 - (size % 512));
  }
  yield Buffer.alloc(1024);
}

// gzip 头第 10 个字节是操作系统代码，zlib 按运行平台填写（Linux 3、Windows 10、macOS 19）。
// 固定为 3（Unix），在哪个系统上打包都得到相同的文件。
export const GZIP_OS_UNIX = 3;

function fixGzipOs() {
  let offset = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (offset <= 9 && offset + chunk.length > 9) chunk[9 - offset] = GZIP_OS_UNIX;
      offset += chunk.length;
      callback(null, chunk);
    },
  });
}

// 直接写 ustar + gzip，而不是调用 npm pack：在 Windows 上打包时也能给 macOS/Linux 可执行文件写入 0755，
// 条目顺序、时间戳和 gzip 头都固定。npm publish <tgz> 发布的就是这个文件本身。
// files: [{ path: 'bin/whisper-cli.exe', source: 绝对路径, mode: 0o755 }]，package.json 排在最前。
export async function writeTarball(files, outFile) {
  await mkdir(dirname(outFile), { recursive: true });
  // 按码点排序，不用 localeCompare，避免不同机器的区域设置导致条目顺序不同。
  const order = (file) => (file.path === 'package.json' ? '' : file.path);
  const sorted = [...files].sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  await pipeline(
    Readable.from(tarStream(sorted), { objectMode: false }),
    createGzip({ level: zlibConstants.Z_BEST_COMPRESSION }),
    fixGzipOs(),
    createWriteStream(outFile),
  );
  return {
    size: (await stat(outFile)).size,
    sha256: await hashFile(outFile),
    integrity: `sha512-${await hashFile(outFile, 'sha512', 'base64')}`,
  };
}
