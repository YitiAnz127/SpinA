import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const inside = (rel: string) => !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);

export async function assertLocalPath(root: string, path: string, label: string): Promise<void> {
  if (!inside(relative(root, path))) {
    // A launcher can mount the project under a directory alias. Rebase only the trusted
    // root / process cwd; links inside the project still undergo the check below.
    root = await realpath(root);
    if (!inside(relative(root, path))) {
      const fromCwd = relative(process.cwd(), path);
      if (inside(fromCwd)) path = resolve(await realpath(process.cwd()), fromCwd);
    }
    if (!inside(relative(root, path))) throw new Error(`${label}必须位于项目内：${path}`);
  }
  for (let current = path; relative(root, current); current = dirname(current)) {
    const info = await lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info?.isSymbolicLink()) throw new Error(`${label}不允许目录链接或符号链接`);
  }
}

export async function assertDatabaseWritePath(root: string, database: string): Promise<void> {
  for (const suffix of ['', '-wal', '-shm', '-journal']) await assertLocalPath(root, database + suffix, '数据库写入路径');
}
