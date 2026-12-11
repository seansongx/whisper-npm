import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { GZIP_OS_UNIX, TAR_MTIME, tarballName, tarballUrls, writeTarball } from '../scripts/lib.mjs';

function readTar(buffer) {
  const entries = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('ascii').replace(/\0.*$/s, '').trim();
    const stored = parseInt(field(148, 8), 8);
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    const sum = copy.reduce((total, byte) => total + byte, 0);
    const size = parseInt(field(124, 12), 8);
    entries.push({
      name: field(0, 100),
      mode: parseInt(field(100, 8), 8),
      size,
      mtime: parseInt(field(136, 12), 8),
      type: field(156, 1),
      magic: header.subarray(257, 263).toString('ascii'),
      checksumOk: stored === sum,
      data: buffer.subarray(offset + 512, offset + 512 + size),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

describe('writeTarball', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'seankit-tar-'));
    await mkdir(join(dir, 'bin'));
    await writeFile(join(dir, 'package.json'), '{"name":"@seankit/demo","version":"1.0.0"}\n');
    await writeFile(join(dir, 'README.md'), '# demo\n');
    await writeFile(join(dir, 'bin', 'whisper'), Buffer.alloc(1000, 7));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const files = () => [
    { path: 'README.md', source: join(dir, 'README.md'), mode: 0o644 },
    { path: 'bin/whisper', source: join(dir, 'bin', 'whisper'), mode: 0o755 },
    { path: 'package.json', source: join(dir, 'package.json'), mode: 0o644 },
  ];

  it('writes package.json first under package/ with valid ustar headers', async () => {
    const out = join(dir, 'out', 'a.tgz');
    await writeTarball(files(), out);
    const entries = readTar(gunzipSync(await readFile(out)));
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ['package/package.json', 'package/README.md', 'package/bin/whisper'],
    );
    for (const entry of entries) {
      assert.equal(entry.checksumOk, true, entry.name);
      assert.equal(entry.type, '0');
      assert.equal(entry.magic, 'ustar\0');
      assert.equal(entry.mtime, TAR_MTIME);
    }
  });

  it('keeps the executable mode for binaries and file contents intact', async () => {
    const out = join(dir, 'out', 'b.tgz');
    await writeTarball(files(), out);
    const entries = readTar(gunzipSync(await readFile(out)));
    const binary = entries.find((entry) => entry.name === 'package/bin/whisper');
    assert.equal(binary.mode, 0o755);
    assert.deepEqual(binary.data, Buffer.alloc(1000, 7));
    assert.equal(entries.find((entry) => entry.name === 'package/README.md').mode, 0o644);
  });

  it('produces identical tarballs for identical input', async () => {
    const first = await writeTarball(files(), join(dir, 'out', 'c.tgz'));
    const second = await writeTarball(files(), join(dir, 'out', 'd.tgz'));
    assert.equal(first.sha256, second.sha256);
    assert.match(first.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
  });

  // zlib 在不同系统上写入不同的操作系统代码，固定后各系统生成的文件才相同。
  it('writes the same gzip header on every operating system', async () => {
    const out = join(dir, 'out', 'e.tgz');
    await writeTarball(files(), out);
    const header = (await readFile(out)).subarray(0, 10);
    assert.equal(header.toString('hex'), `1f8b08000000000002${GZIP_OS_UNIX.toString(16).padStart(2, '0')}`);
  });
});

describe('tarball naming', () => {
  it('matches the npm registry layout', () => {
    assert.equal(tarballName('@seankit/whisper-win32-x64', '1.9.6'), 'seankit-whisper-win32-x64-1.9.6.tgz');
    assert.deepEqual(tarballUrls(['https://registry.npmmirror.com/', 'https://registry.npmjs.org'], '@seankit/whisper', '1.9.6'), [
      'https://registry.npmmirror.com/@seankit/whisper/-/whisper-1.9.6.tgz',
      'https://registry.npmjs.org/@seankit/whisper/-/whisper-1.9.6.tgz',
    ]);
  });
});
