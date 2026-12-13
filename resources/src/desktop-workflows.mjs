import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assertLocalPath } from '../../src/local-path.ts';
import { workflowCatalog } from './desktop-workflow-catalog.mjs';
import { redactor } from './desktop-redact.mjs';

const runner = fileURLToPath(new URL('./desktop-workflow-runner.mjs', import.meta.url));
const maxOutput = 512 * 1024;
const now = () => new Date().toISOString();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const lines = value => value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
const plainName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const structureName = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,126}\.(?:cif|vasp|poscar)|POSCAR)$/iu;

function checkValues(spec, values) {
  if (!object(values) || Object.keys(values).some(k => !spec.fields.some(field => k === field.name))) {
    throw new Error('包含未开放的任务参数。');
  }
  const clean = Object.create(null);
  for (const field of spec.fields) {
    const key = field.name;
    const raw = Object.hasOwn(values, key) ? values[key] : field.value;
    if (field.type === 'checkbox') {
      if (raw != null && typeof raw !== 'boolean') throw new Error('勾选项无效。');
      if (raw) clean[key] = true;
      continue;
    }
    if (raw != null && typeof raw !== 'string' && !(field.type === 'number' && Number.isFinite(raw))) {
      throw new Error(field.label + '格式无效。');
    }
    const value = String(raw ?? '').trim();
    if (!value) {
      if (field.required) throw new Error('请填写或选择' + field.label + '。');
      continue;
    }
    if (value.includes('\0') || value.length > (field.type === 'textarea' ? 512 * 1024 : 4000)) {
      throw new Error(field.label + '过长或包含无效字符。');
    }
    if (field.type === 'select' && !field.options.some(option => option.value === value)) {
      throw new Error(field.label + '已不可用，请刷新任务列表。');
    }
    if (field.type === 'number' && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new Error(field.label + '需要非负整数。');
    }
    clean[key] = value;
  }
  if (clean.paper && !/^[a-zA-Z0-9_-]{1,80}$/.test(clean.paper)) throw new Error('无效的论文编号。');
  if (clean.only) {
    const ids = clean.only.split(/[,，\s]+/);
    if (ids.some(id => !/^(?:SPINA|NEW)-\d{4}$/.test(id))) throw new Error('需要 SPINA-#### 或 NEW-#### 形式的编号。');
    clean.only = ids.join(',');
  }
  if ((clean.run && !plainName.test(clean.run)) || (clean.manual && lines(clean.manual).some(item => !plainName.test(item)))) {
    throw new Error('回放名称只允许字母、数字、下划线和连字符。');
  }
  if (clean.backup && !/^spina-[a-zA-Z0-9_-]+$/.test(clean.backup)) throw new Error('请使用原项目生成的 spina- 开头的备份名称。');
  if (clean.structure && !structureName.test(clean.structure)) throw new Error('请使用 data/structures 中的结构文件名。');
  if (clean.si && clean.si === clean.body) throw new Error('正文和补充材料需选择不同的文件。');
  if (clean.doi && !/^10\.\d{4,9}\/\S+$/i.test(clean.doi)) throw new Error('请填写原论文的有效 DOI。');
  return clean;
}

async function buildTask(spec, values, root, stateDir, temporary) {
  const { program, id } = spec;
  const args = [...spec.args];
  if (program === 'attachment' || program === 'distill') return { program, args, values, stateDir };
  async function local(path) {
    await assertLocalPath(root, resolve(root, path), '任务路径');
    return path;
  }
  async function inputFile(content, ext) {
    const dir = resolve(stateDir, 'workflow-inputs');
    const path = resolve(dir, randomUUID() + ext);
    await assertLocalPath(stateDir, path, '临时输入');
    await mkdir(dir, { recursive: true });
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
    temporary.push(path);
    return path;
  }
  const option = (key, value) => args.push('--' + key + '=' + value);
  for (const [name, value] of Object.entries(values)) {
    switch (name) {
      case 'file':
      case 'packet': {
        let data;
        try { data = JSON.parse(value); } catch { throw new Error('请提供有效 JSON。'); }
        if (id === 'research-computation') {
          if (data?.structures != null && !Array.isArray(data.structures)) throw new Error('structures 应为数组。');
          for (const item of data?.structures ?? []) {
            if (typeof item?.path !== 'string' || !item.path.startsWith('data/structures/') ||
                !structureName.test(item.path.slice('data/structures/'.length))) throw new Error('结构路径只允许 data/structures/ 下的结构文件。');
            await local(item.path);
          }
        }
        option(name, await inputFile(value, '.json'));
        break;
      }
      case 'answer': option(name, await inputFile(value, '.txt')); break;
      case 'structure': option('file', await local('data/structures/' + value)); break;
      case 'backup':
        option(id === 'backup-verify' ? 'verify' : 'restore', await local('backups/' + value));
        if (id === 'backup-restore') option('to', 'backups/restored-' + randomUUID());
        break;
      case 'csv': option(name, await local(value)); break;
      case 'run': option(name, await local('.runtime/replay/' + value + '.sqlite')); break;
      case 'manual':
        for (const key of lines(value)) option(name, await local('.runtime/replay/' + key + '.sqlite'));
        break;
      case 'policy': args.unshift(value); break;
      case 'mode': args.push('--' + value); break;
      case 'papers': case 'samples': case 'entity': case 'value': case 'pair': {
        const key = name === 'papers' ? 'paper' : name === 'samples' ? 'sample' : name;
        for (const item of lines(value)) option(key, item);
        break;
      }
      case 'query': case 'knowledge': break;
      default:
        if (value === true) args.push('--' + name);
        else option(name, value);
    }
  }
  if (id === 'replay-benchmark') {
    const dir = await local('.runtime/replay/paired-' + randomUUID());
    option('dir', dir);
  }
  // parseArgs sees a literal positional, even for a query beginning with "--".
  if (values.query || values.knowledge) args.push('--', values.query ?? values.knowledge);
  return { program, args };
}

function launch(nodePath, root, task, signal, append) {
  return new Promise((resolveTask, reject) => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    if (task.program === 'research') delete env.SPINA_MINERU_URL;
    const child = spawn(nodePath, ['--disable-warning=ExperimentalWarning', runner], {
      cwd: root, windowsHide: true, shell: false, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let timer;
    function stop() {
      if (child.connected && ['distill', 'pages'].includes(task.program)) {
        child.send('abort', () => {});
        timer = setTimeout(() => child.kill(), 3000);
        timer.unref();
      } else child.kill();
    }
    signal.addEventListener('abort', stop, { once: true });
    // Redact whole lines so credentials split across pipe chunks cannot leak.
    for (const stream of [child.stdout, child.stderr])
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', line => append(line + '\n'));
    let failure;
    child.on('error', error => { failure = error; });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolveTask(code);
    });
    child.send(task, error => { if (error) { failure = error; child.kill(); } });
  });
}

export function createDesktopWorkflows({ projectRoot, stateDir, nodePath = process.execPath, getAttachments = () => [] }) {
  const root = resolve(projectRoot);
  const jobs = new Map();
  let current, closing = false;
  const catalog = () => workflowCatalog(getAttachments().filter(f => !f.hidden && /^[a-f0-9]{64}$/.test(f.id)));
  const snapshot = job => ({ ...job.record, output: (job.truncated ? '（较早输出已截断）\n' : '') + job.output });
  async function execute(job, spec, values) {
    const files = [], signal = job.controller.signal;
    let status = 'failed';
    const safe = redactor(process.env);
    const append = value => {
      job.output += safe(value);
      if (job.output.length > maxOutput) {
        job.truncated = true;
        job.output = job.output.slice(-maxOutput);
      }
    };
    try {
      const task = await buildTask(spec, values, root, resolve(stateDir), files);
      signal.throwIfAborted();
      const code = await launch(nodePath, root, task, signal, append);
      status = code === 0 ? 'done' : 'failed';
      if (code !== 0 && !job.output.trim()) append('任务异常退出。');
    } catch (error) {
      if (!signal.aborted) append(error.message);
    } finally {
      for (const path of files) {
        try { await unlink(path); }
        catch (error) { if (error.code !== 'ENOENT') append('\n未能删除临时输入，请检查工作区。'); }
      }
      if (signal.aborted) {
        status = 'cancelled';
        append('\n任务已停止。已完成的操作和已发出的请求不会回滚。');
      }
      job.record.status = status;
      job.record.finishedAt = now();
      current = null;
    }
  }
  async function run(input) {
    if (closing || !object(input)) throw new Error('工作台已关闭或操作无效。');
    if (input.action === 'catalog') return { commands: structuredClone(catalog().map(({ program, args, ...form }) => form)) };
    if (input.action === 'list') return { jobs: [...jobs.values()].reverse().map(job => ({ ...job.record })) };
    if (input.action === 'status' || input.action === 'cancel') {
      const job = jobs.get(input.id);
      if (!job) throw new Error('未找到本次窗口中的任务。');
      if (input.action === 'cancel' && job.record.status === 'running') {
        job.controller.abort();
        await job.done;
      }
      return snapshot(job);
    }
    if (input.action !== 'start') throw new Error('不支持的任务操作。');
    if (current) throw new Error('已有任务在运行，请等待结束或先停止。');
    const spec = catalog().find(item => item.id === input.command);
    if (!spec) throw new Error('未开放该任务。');
    if (spec.confirm && input.confirmed !== true) throw new Error('请先确认本次操作。');
    const values = checkValues(spec, input.values ?? {});
    const id = randomUUID();
    const job = { record: { id, command: spec.id, startedAt: now(), status: 'running' }, output: '', controller: new AbortController() };
    if (jobs.size >= 20) jobs.delete(jobs.keys().next().value);
    jobs.set(id, job);
    current = job;
    job.done = execute(job, spec, values);
    return snapshot(job);
  }
  async function close() {
    closing = true;
    current?.controller.abort();
    await current?.done;
    jobs.clear();
  }
  return { run, close };
}
