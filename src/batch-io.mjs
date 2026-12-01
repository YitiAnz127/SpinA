import { writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

/** @param {string} source @param {string} destination */
export async function renameWithRetry(source, destination, io = { rename, wait: setTimeout }) {
  for (let attempt = 0; ; attempt++) {
    try { await io.rename(source, destination); return; }
    catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || !['EPERM', 'EBUSY', 'EACCES'].includes(String(error.code)) || attempt >= 3) throw error;
      await io.wait(100 * 2 ** attempt);
    }
  }
}

/** @param {string} path @param {string | Uint8Array} content */
export async function replaceFile(path, content, io = { writeFile, rename, rm, wait: setTimeout }) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await io.writeFile(temporary, content, { flag: 'wx' });
    await renameWithRetry(temporary, path, io);
  } finally { await io.rm(temporary, { force: true }); }
}

/** @param {string} path @param {unknown} value */
export async function saveJson(path, value, io = { writeFile, rename, rm, wait: setTimeout }) {
  await replaceFile(path, JSON.stringify(value, null, 2) + '\n', io);
}
