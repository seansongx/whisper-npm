'use strict';

const manifest = require('./manifest.json');

function platformKey(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const resolved = manifest.aliases[key] ?? key;
  return manifest.platforms[resolved] ? resolved : null;
}

function resolveBinaries() {
  const key = platformKey();
  if (!key) return {};
  const entry = manifest.platforms[key];
  const resolved = {};
  for (const [name, file] of Object.entries(entry.binaries)) {
    try {
      resolved[name] = require.resolve(`${entry.package}/${file}`);
    } catch {
      return {};
    }
  }
  return resolved;
}

const binaries = resolveBinaries();

module.exports = {
  path: binaries['whisper-cli'] ?? null,
  binaries,
  version: manifest.whisperVersion,
  manifest,
  platformKey,
};
