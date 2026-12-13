// Runs in its own Node process. SpinA CLIs expect process.argv, use cwd-relative
// files, and some explicitly exit. Never evaluate a string as a command line.
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFile, link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { assertLocalPath } from '../../src/local-path.ts';

const root = process.cwd();
const abort = new AbortController();
const scripts = new Set(['literature', 'batch', 'review', 'research', 'replay', 'report', 'doctor', 'backup', 'export']);
const operations = new Set(['distill_paper', 'sync_verified_matching', 'repair_uncertain_paper', 'resume_distillation_run']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function saveAttachment(stateDir, id, kind) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的附件编号。');
  const { readPaperFile } = await import('../../src/distillation/documents.ts');
  const path = 'data/paper/desktop/' + id + '.pdf';
  const library = resolve(stateDir, 'attachments');
  await assertLocalPath(stateDir, resolve(library, path), '附件来源');
  const { buffer } = await readPaperFile(library, path, abort.signal);
  if (digest(buffer) !== id) throw new Error('附件摘要已改变，请重新选择原件。');
  const file = resolve(root, path);
  await assertLocalPath(root, file, '项目论文');
  await mkdir(dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  await writeFile(temp, buffer, { flag: 'wx' });
  try {
    abort.signal.throwIfAborted();
    try {
      try { await link(temp, file); }
      catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
        await copyFile(temp, file, constants.COPYFILE_EXCL);
      }
    }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (digest((await readPaperFile(root, path, abort.signal)).buffer) !== id) {
        throw new Error('同名项目文件的内容不同，未覆盖。');
      }
    }
  } finally { await unlink(temp); }
  return { path, kind };
}

async function processPaper({ program, args, values, stateDir }) {
  const sources = [];
  for (const kind of ['body', 'si']) {
    if (values[kind]) sources.push(await saveAttachment(stateDir, values[kind], kind));
  }
  if (sources.length) console.log('项目原件\n' + sources.map(s => s.kind + ' · ' + s.path).join('\n'));
  if (program === 'attachment') return;
  const name = args[0];
  if (!operations.has(name)) throw new Error('不支持的蒸馏操作。');
  const { registerDistillationTools } = await import('../../src/distillation/tools.ts');
  const { Check } = await import('typebox/value');
  let tool;
  registerDistillationTools({ registerTool(t) { if (t.name === name) tool = t; }, registerCommand() {} });
  const { body, si, paper, ...input } = values;
  if (paper) input.paper_id = paper;
  if (input.repair_round) input.repair_round = Number(input.repair_round);
  if (sources.length) input.sources = sources;
  if (!Check(tool.parameters, input)) throw new Error('蒸馏参数无效，请核对论文、任务编号及修正版本。');
  const context = { cwd: root, hasUI: false };
  if (name !== 'sync_verified_matching') {
    const { ModelRuntime, ModelRegistry } = await import('@earendil-works/pi-coding-agent');
    const { gptRuntimePaths } = await import('../../src/gpt-profile.mjs');
    context.modelRegistry = new ModelRegistry(await ModelRuntime.create({
      ...gptRuntimePaths(root), modelsStorePath: resolve(root, '.runtime/model-store.json'),
    }));
  }
  abort.signal.throwIfAborted();
  const result = await tool.execute(randomUUID(), input, abort.signal, update => {
    const { paper_id, stage, run_id } = update.details;
    console.log(paper_id + ' · ' + stage + ' · ' + run_id);
  }, context);
  console.log(JSON.stringify(result.details, null, 2));
  if (['failed', 'cancelled'].includes(result.details.status)) process.exitCode = 1;
}

async function checkBatch(args) {
  const selected = args.find(arg => arg.startsWith('--only=')).slice(7).split(',');
  const dir = selected[0].startsWith('NEW-') ? 'jobs/new-500' : '';
  const path = resolve(root, 'data/distillation/batch', dir, 'queue.json');
  const queue = JSON.parse(await readFile(path, 'utf8'));
  const rows = selected.map(id => ({ paper: id, status: queue.find(row => row.paper_id === id)?.status ?? 'missing' }));
  console.log('本次处理结果\n' + rows.map(row => row.paper + ' · ' + row.status).join('\n'));
  if (rows.some(row => !['published', 'published_uncertain', 'already_published', 'checked', 'needs_review', 'skipped'].includes(row.status))) {
    process.exitCode = 1;
  }
}

async function run(task) {
  if (task.program === 'pages') {
    const { rebuildPages } = await import('./desktop-workflow-pages.mjs');
    return rebuildPages(root, abort.signal);
  }
  if (task.program === 'distill' || task.program === 'attachment') return processPaper(task);
  if (!scripts.has(task.program)) throw new Error('不支持的工作流。');
  const script = resolve(root, 'src', task.program + '.mjs');
  await assertLocalPath(root, script, '项目程序');
  process.argv = [process.execPath, script, ...task.args];
  await import(pathToFileURL(script).href);
  if (task.program === 'batch' && !process.exitCode && task.args.some(arg => arg.startsWith('--only=')) &&
      !task.args.includes('--dry-run')) await checkBatch(task.args);
}

if (!process.channel) throw new Error('请从桌面工作台打开任务。');
process.once('disconnect', () => process.exit(130));
const [task] = await once(process, 'message');
process.on('message', message => { if (message === 'abort') abort.abort(); });
process.channel.unref();
try { await run(task); }
catch (error) { console.error(error.message); process.exitCode = 1; }
