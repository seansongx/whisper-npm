import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { missingDlls, referencedDlls, selectFiles, undecidedLibraries } from '../scripts/lib.mjs';

describe('selectFiles', () => {
  const available = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu-x64.dll', 'ggml-cpu-haswell.dll', 'SDL2.dll', 'main.exe'];

  it('picks exact names and wildcard matches, sorted by code point', () => {
    assert.deepEqual(selectFiles(available, ['whisper-cli.exe', 'ggml-cpu-*.dll', 'ggml.dll']), [
      'ggml-cpu-haswell.dll',
      'ggml-cpu-x64.dll',
      'ggml.dll',
      'whisper-cli.exe',
    ]);
  });

  it('sorts by code point, not by locale', () => {
    assert.deepEqual(selectFiles(['b.dll', 'SDL2.dll', 'a.dll'], ['*.dll']), ['SDL2.dll', 'a.dll', 'b.dll']);
  });

  it('treats dots literally and does not match partial names', () => {
    assert.throws(() => selectFiles(['ggmlXdll', 'my-ggml.dll.bak'], ['ggml.dll']), /ggml\.dll/);
  });

  it('fails when a pattern matches nothing', () => {
    assert.throws(() => selectFiles(available, ['whisper-vad-speech-segments.exe']), /whisper-vad-speech-segments\.exe/);
  });

  it('lists a file once even when two patterns match it', () => {
    assert.deepEqual(selectFiles(available, ['ggml.dll', 'ggml*.dll']), ['ggml-base.dll', 'ggml-cpu-haswell.dll', 'ggml-cpu-x64.dll', 'ggml.dll']);
  });
});

describe('dll references', () => {
  it('finds dll names in binary content, lowercased and unique', () => {
    const text = 'xx\0WHISPER.dll\0junk\0ggml.dll\0KERNEL32.dll\0whisper.dll\0';
    assert.deepEqual(referencedDlls(text), ['ggml.dll', 'kernel32.dll', 'whisper.dll']);
  });

  it('reports libraries from the upstream archive that were left out', () => {
    const references = { 'whisper-cli.exe': ['whisper.dll', 'ggml.dll', 'kernel32.dll'], 'whisper.dll': ['ggml-base.dll'] };
    const available = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'SDL2.dll'];
    assert.deepEqual(missingDlls(references, available, ['whisper-cli.exe', 'whisper.dll']), ['ggml-base.dll', 'ggml.dll']);
    assert.deepEqual(missingDlls(references, available, ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll']), []);
  });

  it('makes every upstream library either packed or explicitly left out', () => {
    const available = ['whisper-cli.exe', 'ggml.dll', 'ggml-cpu-x64.dll', 'ggml-blas.dll', 'SDL2.dll', 'libwhisper.so.1', 'notes.txt'];
    assert.deepEqual(undecidedLibraries(available, ['whisper-cli.exe', 'ggml.dll'], ['sdl2.dll']), ['ggml-blas.dll', 'ggml-cpu-x64.dll', 'libwhisper.so.1']);
    assert.deepEqual(undecidedLibraries(available, ['whisper-cli.exe', 'ggml.dll', 'ggml-cpu-x64.dll', 'ggml-blas.dll', 'libwhisper.so.1'], ['SDL2.dll']), []);
  });

  it('ignores system libraries and matches names without regard to case', () => {
    const references = { 'a.exe': ['sdl2.dll', 'vcruntime140.dll'] };
    assert.deepEqual(missingDlls(references, ['a.exe', 'SDL2.dll'], ['a.exe']), ['SDL2.dll']);
    assert.deepEqual(missingDlls(references, ['a.exe', 'SDL2.dll'], ['a.exe', 'SDL2.dll']), []);
  });
});

describe('sources.json', () => {
  it('keeps every program inside the selected files and pins the upstream archive', async () => {
    const config = JSON.parse(await readFile(new URL('../sources.json', import.meta.url), 'utf8'));
    assert.match(config.packageVersion, /^\d+\.\d+\.\d+$/);
    for (const [platform, spec] of Object.entries(config.platforms)) {
      assert.match(spec.upstream.sha256, /^[0-9a-f]{64}$/, platform);
      assert.ok(spec.upstream.size > 0, platform);
      assert.ok(spec.binaries['whisper-cli'], platform);
      // 用真正的 files 模式去选：通配符的那几项各补一个能匹配上的文件名，程序本身必须被选中。
      const programs = Object.values(spec.binaries);
      const available = [...programs, ...spec.files.map((pattern) => pattern.replaceAll('*', 'x'))];
      const picked = selectFiles(available, spec.files);
      for (const program of programs) assert.ok(picked.includes(program), `${platform}: ${program}`);
      for (const file of spec.excludeLibraries ?? []) assert.ok(!picked.includes(file), `${platform}: ${file}`);
    }
    for (const target of Object.values(config.aliases)) assert.ok(config.platforms[target], target);
  });
});

const templates = new URL('../templates/', import.meta.url);
const hostKey = `${process.platform}-${process.arch}`;
const ext = process.platform === 'win32' ? '.exe' : '';
const dirs = [];

// 在临时目录里搭一个 node_modules：主包 + 可选的当前平台包。
async function install({ programs }) {
  const dir = await mkdtemp(join(tmpdir(), 'seankit-whisper-'));
  dirs.push(dir);
  const main = join(dir, 'node_modules', '@seankit', 'whisper');
  await mkdir(main, { recursive: true });
  for (const file of ['index.js', 'index.mjs']) await copyFile(new URL(file, templates), join(main, file));
  const binaries = { 'whisper-cli': `bin/whisper-cli${ext}`, 'whisper-vad-speech-segments': `bin/whisper-vad-speech-segments${ext}` };
  const manifest = {
    tool: 'whisper',
    whisperVersion: '1.9.6',
    packageVersion: '1.9.6',
    aliases: { 'win32-arm64': 'win32-x64' },
    platforms: {
      'win32-x64': { package: '@seankit/whisper-win32-x64', binaries: { 'whisper-cli': 'bin/whisper-cli.exe' } },
      [hostKey]: { package: `@seankit/whisper-${hostKey}`, binaries },
    },
  };
  await writeFile(join(main, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(join(main, 'package.json'), JSON.stringify({ name: '@seankit/whisper', version: '1.9.6', main: 'index.js' }));

  const resolved = {};
  if (programs.length) {
    const platformDir = join(dir, 'node_modules', '@seankit', `whisper-${hostKey}`);
    await mkdir(join(platformDir, 'bin'), { recursive: true });
    await writeFile(join(platformDir, 'package.json'), JSON.stringify({ name: `@seankit/whisper-${hostKey}`, version: '1.9.6' }));
    for (const program of programs) {
      await writeFile(join(platformDir, binaries[program]), 'fake');
      // require.resolve 用 fs.realpathSync 取真实路径，这里用同一个函数比较。
      resolved[program] = realpathSync(join(platformDir, binaries[program]));
    }
  }
  return { require: createRequire(join(dir, 'app.js')), main, resolved };
}

after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

describe('whisper main package entry', () => {
  const all = ['whisper-cli', 'whisper-vad-speech-segments'];

  it('resolves every program from the installed platform package', async () => {
    const { require, resolved } = await install({ programs: all });
    const api = require('@seankit/whisper');
    assert.equal(api.path, resolved['whisper-cli']);
    assert.deepEqual(api.binaries, resolved);
    assert.equal(api.version, '1.9.6');
  });

  it('returns null and no programs when the platform package is missing', async () => {
    const { require } = await install({ programs: [] });
    const api = require('@seankit/whisper');
    assert.equal(api.path, null);
    assert.deepEqual(api.binaries, {});
  });

  it('returns nothing when the platform package is incomplete', async () => {
    const { require } = await install({ programs: ['whisper-cli'] });
    const api = require('@seankit/whisper');
    assert.equal(api.path, null);
    assert.deepEqual(api.binaries, {});
  });

  it('maps Windows on ARM to the x64 build and rejects unknown platforms', async () => {
    const { require } = await install({ programs: [] });
    const { platformKey } = require('@seankit/whisper');
    assert.equal(platformKey('win32', 'arm64'), 'win32-x64');
    assert.equal(platformKey('freebsd', 'x64'), null);
  });

  it('exposes the same values through the ESM entry', async () => {
    const { main, resolved } = await install({ programs: all });
    const esm = await import(pathToFileURL(join(main, 'index.mjs')).href);
    assert.equal(esm.path, resolved['whisper-cli']);
    assert.deepEqual(esm.binaries, resolved);
    assert.equal(esm.version, '1.9.6');
    assert.equal(typeof esm.platformKey, 'function');
  });
});
