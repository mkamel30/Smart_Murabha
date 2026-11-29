import path from 'path';
import { createRequire } from 'module';

interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(blob: Buffer): string;
}

let cached: SafeStorageLike | null | undefined;

function resolveElectron(): { safeStorage?: SafeStorageLike } | null {
  // Anchored to the bundle itself first: the launcher's working directory is not guaranteed to be the
  // program folder, and Electron resolves 'electron' as a builtin for files inside the app archive.
  const anchors: string[] = [];
  if (typeof __dirname === 'string') anchors.push(__dirname);
  anchors.push(process.cwd());

  for (const dir of anchors) {
    try {
      const req = createRequire(path.join(dir, 'index.cjs'));
      const electron = req('electron') as { safeStorage?: SafeStorageLike };
      if (electron?.safeStorage) return electron;
    } catch {
      // try the next anchor
    }
  }
  return null;
}

/**
 * The packaged backend is require()d inside the Electron main process, so Electron's safeStorage is
 * reachable from here. The dev backend is a plain forked node process where it is not.
 */
export function getSafeStorage(): SafeStorageLike | null {
  if (cached !== undefined) return cached;

  cached = null;
  if (!process.versions.electron) return cached;

  const electron = resolveElectron();
  const api = electron?.safeStorage;
  if (api && typeof api.isEncryptionAvailable === 'function' && api.isEncryptionAvailable()) {
    cached = api;
  }
  return cached;
}

export function encryptionAvailable(): boolean {
  return getSafeStorage() !== null;
}

export function encryptSecret(plain: string): string {
  const api = getSafeStorage();
  if (!api) {
    throw new Error('SAFE_STORAGE_UNAVAILABLE');
  }
  return api.encryptString(plain).toString('base64');
}

export function decryptSecret(blob: string): string {
  const api = getSafeStorage();
  if (!api) {
    throw new Error('SAFE_STORAGE_UNAVAILABLE');
  }
  try {
    return api.decryptString(Buffer.from(blob, 'base64'));
  } catch {
    // DPAPI blobs are bound to the Windows account, so a copied folder cannot decrypt.
    throw new Error('SECRET_UNREADABLE');
  }
}
