import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { assertLocalPath } from '../../src/local-path.ts';
import { loadBoundKnowledgePages } from '../../src/knowledge-pages.ts';

const exec = promisify(execFile);
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const previousHash = path => hash(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

export async function rebuildPages(root, signal) {
  const script = resolve(root, 'src/literature/knowledge-source-pages.py');
  const database = resolve(root, 'data/distillation/spina.sqlite');
  const active = resolve(root, 'data/literature/working-knowledge-pages.jsonl');
  if (process.env.SPINA_KNOWLEDGE_PAGES?.trim() && resolve(root, process.env.SPINA_KNOWLEDGE_PAGES.trim()) !== active) {
    throw new Error('当前配置指定了其他快照，不能从桌面覆盖自定义路径。');
  }
  for (const path of [script, database, active]) await assertLocalPath(root, path, '原页快照');
  const previous = await previousHash(active);
  const dir = dirname(active);
  await mkdir(dir, { recursive: true });
  const temp = await mkdtemp(resolve(dir, '.build-pages-'));
  const next = resolve(temp, 'next.jsonl');
  try {
    const installed = resolve(homedir(), 'AppData/Local/Programs/Python/Python313/python.exe');
    const python = existsSync(installed) ? installed : process.platform === 'win32' ? 'python' : 'python3';
    console.log('正在核对工作库和本地原件，逐页提取文字……');
    const { stdout } = await exec(python, ['-I', '-B', '-X', 'utf8', script, '--database', database, '--project-root', root,
      '--output', next], { cwd: root, windowsHide: true, signal });
    const summary = JSON.parse(stdout);
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.included_papers || !summary.source_outcomes?.nonempty_pages) {
      throw new Error('没有取得可用的正文页，未切换快照。请核对工作库中的原件和 pdftotext。');
    }
    const parsed = await loadBoundKnowledgePages(next, database);
    if (parsed.pages.length !== summary.source_outcomes.nonempty_pages || await hash(next) !== summary.file_sha256) {
      throw new Error('新快照校验失败，原快照保留。');
    }
    if (previous === summary.file_sha256) { console.log('当前快照已是最新。'); return; }
    if (await previousHash(active) !== previous) throw new Error('运行期间原页快照已变更，请重试。');
    if (previous) {
      const backup = resolve(dir, 'working-knowledge-pages.previous-' + randomUUID() + '.jsonl');
      await copyFile(active, backup, constants.COPYFILE_EXCL);
      console.log('旧快照副本 ' + backup);
      if (await hash(backup) !== previous) throw new Error('旧快照副本校验失败，未替换。');
    }
    const wal = await stat(database + '-wal').catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (wal?.size || await hash(database) !== summary.database_sha256) throw new Error('工作库已变更，请稍后重新生成。');
    signal.throwIfAborted();
    await rename(next, active);
    console.log('已启用 ' + active);
  } finally {
    if (dirname(temp) === dir) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
