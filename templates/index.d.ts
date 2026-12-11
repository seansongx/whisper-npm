export interface PackagedFile {
  /** Path inside the package. Inside the tarball it is prefixed with "package/". */
  path: string;
  size: number;
  /** SHA-256 of the file, hex. */
  sha256: string;
}

export interface PlatformEntry {
  /** npm package that holds this platform's programs, e.g. "@seankit/whisper-win32-x64". */
  package: string;
  version: string;
  /** Tarball file name as published to the registry. */
  file: string;
  /** Tarball size in bytes. */
  size: number;
  /** SHA-256 of the tarball, hex. */
  sha256: string;
  /** npm integrity string (sha512) of the tarball. */
  integrity: string;
  /** Path of whisper-cli inside the package. Inside the tarball it is prefixed with "package/". */
  binary: string;
  binarySha256: string;
  binarySize: number;
  /** Every program in the package: name without extension to its path inside the package. */
  binaries: Record<string, string>;
  /** Every program and library in the package. They must stay in the same directory to run. */
  files: PackagedFile[];
  license: string;
  rustTargets: string[];
  /** Tarball URLs, mirror first. Every URL serves the same file. */
  urls: string[];
}

export interface Manifest {
  tool: 'whisper';
  whisperVersion: string;
  packageVersion: string;
  /** Platform keys that reuse another platform's build, e.g. win32-arm64 runs the x64 build. */
  aliases: Record<string, string>;
  platforms: Record<string, PlatformEntry>;
}

/** Absolute path of whisper-cli for the current platform, or null when unavailable. */
export declare const path: string | null;
/** Absolute paths of every program for the current platform, by name; empty when unavailable. */
export declare const binaries: Record<string, string>;
/** whisper.cpp release version of the bundled programs, e.g. "1.9.6". */
export declare const version: string;
export declare const manifest: Manifest;
/** Manifest platform key for a Node.js platform and arch, after aliases; null when unsupported. */
export declare function platformKey(platform?: string, arch?: string): string | null;
