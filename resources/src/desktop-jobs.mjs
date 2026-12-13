import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdirSync, realpathSync } from 'node:fs';
import { copyFile, link, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assertLocalPath } from '../../src/local-path.ts';
import { createResearchWorkspace } from './desktop-workspace.mjs';

const maxBytes = 50 * 1024 * 1024;
const worker = fileURLToPath(new URL('./desktop-job-worker.mjs', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const iso = () => new Date().toISOString();

async function pdfBytes(path) {
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error('请选择不超过 50 MiB 的 PDF 文件');
    const chunks = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({ end: maxBytes, autoClose: false })) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('PDF 读取期间超过 50 MiB');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('文件中缺少 PDF 文件头');
    return bytes;
  } finally { await handle.close(); }
}

async function storePdf(root, source) {
  if (typeof source !== 'string' || !isAbsolute(source) || extname(source).toLowerCase() !== '.pdf')
    throw new Error('请选择本机上的 PDF 文件');
  const bytes = await pdfBytes(source);
  const id = digest(bytes);
  const path = `data/paper/desktop/${id}.pdf`;
  const dest = resolve(root, path);
  await assertLocalPath(root, dest, 'PDF 存储路径');
  await mkdir(dirname(dest), { recursive: true });
  const tmp = resolve(dirname(dest), `.${randomUUID()}.tmp`);
  await writeFile(tmp, bytes, { flag: 'wx' });
  try {
    try { await link(tmp, dest); }
    catch (error) {
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
      await copyFile(tmp, dest, constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (digest(await pdfBytes(dest)) !== id) throw new Error('项目内已有同名副本，内容校验失败。请核对该文件后重试。');
  } finally { await unlink(tmp); }
  return { id, name: basename(source), size: bytes.length, path };
}

function textField(value, name, limit) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit || text.includes('\0')) throw new Error(`请填写${name}（最多 ${limit} 字）`);
  return text;
}

function append(row, value) {
  row.log = (row.log + value).slice(-24000);
}

export function createDesktopJobs({ projectRoot, stateDir, nodePath = process.execPath }) {
  const root = realpathSync(resolve(projectRoot));
  mkdirSync(stateDir, { recursive: true });
  const library = resolve(stateDir, 'attachments');
  mkdirSync(library, { recursive: true });
  const workspace = createResearchWorkspace(root, stateDir);
  const db = new DatabaseSync(resolve(stateDir, 'attachments.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS papers (id TEXT PRIMARY KEY, row_json TEXT NOT NULL)');
  const upsert = db.prepare('INSERT INTO papers VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET row_json=excluded.row_json');
  const rows = new Map();
  const save = row => { upsert.run(row.id, JSON.stringify(row)); rows.set(row.id, row); };
  for (const { row_json } of db.prepare('SELECT row_json FROM papers').all()) {
    const row = JSON.parse(row_json);
    if (row.status === 'running') {
      row.status = 'interrupted';
      append(row, '\n上次运行已中断，可以重新执行。\n');
      save(row);
    } else rows.set(row.id, row);
  }
  let active, closing;
  let tail = Promise.resolve();
  let readTail = Promise.resolve();
  const readers = new Set();
  function serialize(fn) {
    if (closing) return Promise.reject(new Error('桌面论文队列正在关闭'));
    const operation = tail.then(fn);
    tail = operation.catch(() => {});
    return operation;
  }
  const list = () => [...rows.values()].filter(row => !row.hidden)
    .sort((a, b) => b.addedAt.localeCompare(a.addedAt) || a.name.localeCompare(b.name))
    .map(({ hidden, ...row }) => ({ ...row, actions: row.status === 'running' ? [] : ['search'] }));
  function visible(id) {
    const row = rows.get(id);
    if (!row || row.hidden) throw new Error('队列中没有这篇论文');
    return row;
  }
  function importFiles(paths) {
    return serialize(async () => {
      if (!Array.isArray(paths)) throw new Error('需要本机 PDF 路径列表');
      for (const source of paths) {
        let file;
        try { file = await storePdf(library, source); }
        catch (error) { throw new Error(`${typeof source === 'string' ? basename(source) : 'PDF'}：${error.message}`); }
        const prior = rows.get(file.id);
        if (prior?.hidden) save({ ...prior, hidden: false, addedAt: iso() });
        else if (!prior) save({ ...file, addedAt: iso(), status: 'ready', action: null,
          title: basename(file.name, extname(file.name)), log: '已保存到本机附件。\n' });
      }
      return list();
    });
  }
  function startRead(row, { page, query }, signal) {
    signal?.throwIfAborted();
    if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) throw new Error('页码应为从 1 开始的整数');
    const request = { id: row.id, page, query: page === undefined ? textField(query, '检索词', 250) : undefined };
    const child = spawn(nodePath, ['--disable-warning=ExperimentalWarning', worker, JSON.stringify(request)], {
      cwd: library, windowsHide: true, shell: false, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let result, failure, stderr = '';
    const task = {
      stop(message) { failure ??= new Error(message); child.kill(); },
    };
    const abort = () => task.stop('附件读取已取消。');
    const timer = setTimeout(() => task.stop('读取 PDF 超时，请重试或指定所需页码。'), 60000);
    timer.unref();
    signal?.addEventListener('abort', abort, { once: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('message', value => { result = value; });
    child.on('error', error => { failure ??= error; });
    task.done = new Promise((accept, reject) => child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      readers.delete(task);
      if (failure || code !== 0 || !result) reject(failure || new Error(stderr.trim() || '读取附件失败。'));
      else accept({ name: row.name, ...result });
    }));
    readers.add(task);
    return task;
  }
  function readAttachment(input, signal) {
    if (closing) return Promise.reject(new Error('应用正在关闭。'));
    // A chat can request several excerpts. Keep PDF memory bounded while leaving the UI responsive.
    const operation = readTail.then(async () => {
      if (closing) throw new Error('应用正在关闭。');
      const row = visible(input?.id);
      const result = await startRead(row, input, signal).done;
      visible(row.id);
      return result;
    });
    readTail = operation.catch(() => {});
    return operation;
  }
  function run(input) {
    return serialize(() => {
      if (active) throw new Error('已有论文任务正在运行，请待其结束后重试');
      const row = visible(input?.id);
      if (input.action !== 'search') throw new Error('附件支持按关键词检索原文');
      const query = textField(input.query, '检索词', 250);
      const task = startRead(row, { query });
      row.status = 'running';
      row.action = 'search';
      row.log = '正在逐页查找……\n';
      save(row);
      active = task.done.then(result => {
        row.status = 'done';
        row.log = result.matches.map(match => `第 ${match.page} 页\n${match.text}\n`).join('\n');
        append(row, `在 ${result.textPages}/${result.total} 页的文字层查找「${query}」，命中 ${result.matchedPages} 页。`);
        if (result.matches.length < result.matchedPages) append(row, `已显示前 ${result.matches.length} 页。`);
      }, error => {
        row.status = closing ? 'interrupted' : 'failed';
        row.log = error.message;
      }).finally(() => {
        active = null;
        save(row);
      });
      return list();
    });
  }
  function remove({ id }) {
    return serialize(() => {
      const row = visible(id);
      if (row.status === 'running') throw new Error('请等待论文任务结束再移出队列');
      save({ ...row, hidden: true });
      return list();
    });
  }
  function close() {
    if (!closing) closing = tail.then(async () => {
      for (const reader of readers) reader.stop('应用已关闭，附件读取已中断。');
      await Promise.allSettled([active, readTail]);
      await workspace.close();
      db.close();
    });
    return closing;
  }
  return { list, importFiles, run, remove, readAttachment, close, research: workspace.research };
}
