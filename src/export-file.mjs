import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { assertLocalPath } from './local-path.ts';
import { replaceFile } from './batch-io.mjs';

export async function writeExport(root, output, content, database, force = false) {
  await assertLocalPath(root, output, '导出路径');
  const protectedPaths = [await realpath(database), resolve(root, 'data/distillation/spina.sqlite'), resolve(root, 'data/demo/spina.sqlite'), resolve(root, 'data/research/research.sqlite')];
  if (protectedPaths.some(path => !relative(path, output))) throw new Error('导出路径不能覆盖数据库');
  const existing = await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const refuse = () => new Error(`输出文件已存在，拒绝覆盖：${output}；换一个 --output 或加 --force`);
  if (existing && !force) throw refuse();
  if (existing) {
    if (!existing.isFile()) throw new Error('导出目标必须是普通文件');
    const fd = await open(output, 'r');
    try {
      const header = Buffer.alloc(16);
      await fd.read(header);
      if (header.equals(Buffer.from('SQLite format 3\0'))) throw new Error('导出路径不能覆盖数据库');
    } finally { await fd.close(); }
  }
  await mkdir(dirname(output), { recursive: true });
  await assertLocalPath(root, output, '导出路径');
  if (force) await replaceFile(output, content);
  else {
    const handle = await open(output, 'wx').catch(error => { if (error.code === 'EEXIST') throw refuse(); throw error; });
    try { await handle.writeFile(content, 'utf8'); }
    catch (error) { await handle.close(); await unlink(output); throw error; }
    await handle.close();
  }
}
