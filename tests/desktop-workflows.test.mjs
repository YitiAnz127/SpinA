import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesktopWorkflows } from '../resources/src/desktop-workflows.mjs';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function workspace(t, scripts = true) {
  const base = resolve('.runtime/tests');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'desktop-workflows-'));
  const stateDir = join(root, 'state');
  const files = [];
  const workflows = createDesktopWorkflows({ projectRoot: root, stateDir, getAttachments: () => files });
  t.after(async () => {
    await workflows.close();
    assert.equal(dirname(root), base);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  // The real CLIs derive their working DB from import.meta.url. Copy only code
  // into a disposable project so even confirmed writes cannot touch real data.
  if (scripts) {
    await cp(resolve('src'), join(root, 'src'), { recursive: true });
    await cp(resolve('package.json'), join(root, 'package.json'));
  }
  const run = workflows.run;
  async function finish(command, values = {}, confirmed = false, expected = 'done') {
    let job = await run({ action: 'start', command, values, confirmed });
    const end = Date.now() + 60000;
    while (job.status === 'running' && Date.now() < end) {
      await delay(40);
      job = await run({ action: 'status', id: job.id });
    }
    assert.equal(job.status, expected, command + '\n' + job.output);
    return job.output;
  }
  return { run, finish, files, root, stateDir };
}

test('desktop workflow catalog is a fixed allowlist with explicit confirmation and typed inputs', async t => {
  const { run } = await workspace(t, false);
  const { commands } = await run({ action: 'catalog' });
  assert.equal(new Set(commands.map(c => c.id)).size, commands.length);
  for (const command of commands) {
    assert.equal('program' in command, false);
    assert.equal('args' in command, false);
    assert.equal(new Set(command.fields.map(f => f.name)).size, command.fields.length);
  }
  const start = (command, values = {}, confirmed = false) => run({ action: 'start', command, values, confirmed });
  for (const id of ['distill', 'batch-run', 'repair', 'review-apply', 'weknora-index', 'backup-restore', 'research-ingest']) {
    await assert.rejects(start(id, {}, 'true'), /请先确认/);
  }
  await assert.rejects(start('../src/cli.mjs'), /未开放/);
  await assert.rejects(start('review-list', { database: '../data/demo/spina.sqlite' }), /未开放/);
  await assert.rejects(start('literature-status', { verify: 'false' }), /勾选项/);
  await assert.rejects(start('batch-run', { only: '--after=NEW-0001' }, true), /编号/);
  await assert.rejects(start('replay-status', { run: '..\\..\\spina' }), /回放名称/);
  await assert.rejects(start('research-structure', { structure: '..\\secret.cif' }), /结构文件名/);
  await assert.rejects(start('backup-verify', { backup: '..\\' }), /备份名称/);
  assert.deepEqual(await run({ action: 'list' }), { jobs: [] });
});

test('only visible desktop PDFs can be copied, keyed by hash and without replacing project files', async t => {
  const { root, run, files, stateDir, finish } = await workspace(t, false);
  const bytes = Buffer.from('%PDF-1.7\n% desktop attachment test');
  const body = hash(bytes);
  const row = { id: body, name: 'Verified.pdf', path: '../ignored.pdf' };
  const rel = join('data/paper/desktop', body + '.pdf');
  const file = join(stateDir, 'attachments', rel);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  files.push({ ...row, hidden: true });
  const request = { action: 'start', command: 'attachment-import', values: { body }, confirmed: true };
  await assert.rejects(run(request), /已不可用/);
  files.push(row);
  const result = await finish('attachment-import', { body }, true);
  assert.ok(result.includes(body));
  assert.deepEqual(await readFile(join(root, rel)), bytes);
  await writeFile(join(root, rel), '%PDF-1.7\ndifferent content');
  assert.match(await finish('attachment-import', { body }, true, 'failed'), /未覆盖/);
  assert.equal(await readFile(join(root, rel), 'utf8'), '%PDF-1.7\ndifferent content');
  await writeFile(file, '%PDF-1.7\nchanged source');
  assert.match(await finish('attachment-import', { body }, true, 'failed'), /摘要已改变/);
});

test('original review, evidence, research, export and report workflows share the same disposable work DB', async t => {
  const { root, stateDir, finish } = await workspace(t);
  const paper = 'SPINA-0001';
  const store = await ExperimentStore.open(root);
  try {
    const record = makeRecord({ paperId: paper, samples: [makeSample({ id: 'S1' })] });
    store.publish(record, store.getPaperState(paper));
  } finally { store.close(); }
  const db = join(root, 'data/distillation/spina.sqlite');
  const initial = hash(await readFile(db));
  const template = JSON.parse(await finish('review-template', { paper, reviewer: '测试' }));
  assert.equal(template.record_ref.paper_id, paper);
  const decision = { ...template, reason: '核对原文', decisions: [{ action: 'confirm', field_path: 'samples.S1.steps.ST1.conditions.temperature' }] };
  const file = JSON.stringify(decision);
  assert.match(await finish('review-preview', { file }), /演练/);
  assert.match(await finish('research-identity', { paper, sample: 'S1' }), /NiFe2O4/);
  const packet = JSON.stringify([{ paper_id: paper, source_id: 'src_1', page: 3, quote: 'temperature 100 °C' }]);
  assert.match(await finish('audit-answer', { packet, answer: '110 °C [SPINA-0001|src_1|p4]' }), /page_not_shown/);
  assert.deepEqual(await readdir(join(stateDir, 'workflow-inputs')), []);
  assert.match(await finish('export', { papers: paper + ':S1', format: 'md' }, true), /已导出/);
  assert.equal((await readdir(join(root, 'exports'))).length, 1);
  await finish('report', {}, true);
  assert.equal((await readdir(join(root, 'reports'))).length, 1);
  assert.equal(hash(await readFile(db)), initial);
  assert.match(await finish('review-apply', { file }, true), /已发布/);
  assert.match(await finish('review-apply', { file }, true, 'failed'), /版本不一致/);
  assert.match(await finish('review-history', { paper }), /核对原文/);
  await finish('backup', {}, true);
  const [backup] = await readdir(join(root, 'backups'));
  await finish('backup-verify', { backup });
  await finish('backup-restore', { backup }, true);
  assert.ok((await readdir(join(root, 'backups'))).some(name => name.startsWith('restored-')));
});

test('manual replay freezes a selection before reveal, and verifies the original local CSV', async t => {
  const { root, finish } = await workspace(t);
  await mkdir(join(root, 'data/replay'), { recursive: true });
  await writeFile(join(root, 'data/replay/K2CO3-all.csv'), 'metal_initial_conc,metal_mmol,K2CO3_initial_conc,rate,precipitation_order,XRD,singlephase,FeCl3\n1,2,3,4,0,test,true,0\n');
  const run = 'test1';
  const view = JSON.parse(await finish('replay-start', { run, budget: '1' }, true));
  assert.equal(view.history.length, 0);
  const candidate = view.candidates[0].candidate_id;
  const choice = JSON.parse(await finish('replay-choose', { run, candidate, probability: '0.6', reason: 'test' }, true));
  assert.equal(choice.outcome, null);
  const reveal = JSON.parse(await finish('replay-reveal', { run }, true));
  assert.equal(reveal.outcome.single_phase, true);
  assert.equal(JSON.parse(await finish('replay-verify', { run })).verified_observations, 1);
  const comparison = JSON.parse(await finish('replay-benchmark', { budget: '1', seeds: '7', manual: run }, true));
  assert.equal(comparison.trajectories[0].manual.hits, 1);
});

function paperBytes() {
  const body = 'BT /F1 11 Tf 40 680 Td (Sample S1 was annealed at 900 C for 4 h.) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /MediaBox [0 0 700 700] /Contents 5 0 R >>',
    '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream'];
  let output = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, item] of objects.entries()) {
    offsets.push(String(output.length).padStart(10, '0') + ' 00000 n \n');
    output += (index + 1) + ' 0 obj\n' + item + '\nendobj\n';
  }
  return output + 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + output.length + '\n%%EOF';
}

test('batch preflight, local full-text indexing, filtering and digest verification use the selected project', async t => {
  const { root, finish } = await workspace(t);
  const paper = 'SPINA-0101';
  const record = makeRecord({ paperId: paper, samples: [makeSample({ id: 'S1' })] });
  const bytes = paperBytes();
  Object.assign(record.sources[0], { page_count: 1, sha256: hash(bytes) });
  await mkdir(join(root, 'data/literature'), { recursive: true });
  await mkdir(join(root, 'data/paper'), { recursive: true });
  await writeFile(join(root, 'data/literature/selected-500.jsonl'), JSON.stringify(record.paper));
  await writeFile(join(root, record.sources[0].path), bytes);
  const store = await ExperimentStore.open(root);
  try { store.publish(record, store.getPaperState(paper)); }
  finally { store.close(); }
  const preflight = JSON.parse(await finish('batch-preview', { only: paper }));
  assert.equal(preflight.counts.already_published, 1);
  const plan = JSON.parse(await finish('literature-sync-preview'));
  assert.equal(plan.counts.ready, 1);
  await finish('literature-index', { paper }, true);
  const status = JSON.parse(await finish('literature-status', { paper, verify: true }));
  assert.equal(status.sources, 1);
  const result = await finish('literature-search', { paper, query: 'annealed', source: 'body' });
  assert.match(result, /Sample S1 was annealed/);
  assert.match(await finish('literature-search', { paper, query: '--backend=weknora' }), /"backend": "local"/);
});

test('page rebuild checks DB binding and preserves the previous snapshot on failed extraction', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (spawnSync(python, ['-I', '-c', 'import hashlib; assert hasattr(hashlib,"file_digest")'], { windowsHide: true }).status !== 0 ||
      spawnSync('pdftotext', ['-v'], { windowsHide: true }).status !== 0) return t.skip('requires Python 3.11+ and pdftotext');
  const { root, finish } = await workspace(t);
  const record = makeRecord({ paperId: 'SPINA-0101', samples: [makeSample({ id: 'S1' })] });
  const original = join(root, record.sources[0].path);
  const path = join(root, 'data/literature/working-knowledge-pages.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dirname(original), { recursive: true });
  await writeFile(path, 'previous snapshot');
  const bytes = paperBytes();
  await writeFile(original, bytes);
  Object.assign(record.sources[0], { page_count: 1, sha256: hash(bytes) });
  const store = await ExperimentStore.open(root);
  try { store.publish(record, store.getPaperState(record.paper.paper_id)); }
  finally { store.close(); }
  assert.match(await finish('knowledge-pages', {}, true), /已启用/);
  const active = await readFile(path, 'utf8');
  const [header, page] = active.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(header.database_sha256, hash(await readFile(join(root, 'data/distillation/spina.sqlite'))));
  assert.match(page.text, /annealed/);
  const name = (await readdir(dirname(path))).find(name => name.includes('.previous-'));
  assert.equal(await readFile(join(dirname(path), name), 'utf8'), 'previous snapshot');
  await writeFile(original, 'changed');
  assert.match(await finish('knowledge-pages', {}, true, 'failed'), /未切换/);
  assert.equal(await readFile(path, 'utf8'), active);
});

test('a running workflow survives view changes, refuses overlap and supports cancellation', async t => {
  const { root, run } = await workspace(t, false);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/review.mjs'), 'setInterval(() => {}, 1000);');
  const job = await run({ action: 'start', command: 'review-list' });
  assert.equal((await run({ action: 'list' })).jobs[0].id, job.id);
  await assert.rejects(run({ action: 'start', command: 'review-list' }), /已有任务/);
  await delay(250);
  assert.equal((await run({ action: 'cancel', id: job.id })).status, 'cancelled');
  assert.equal((await run({ action: 'status', id: job.id })).status, 'cancelled');
});

test('the workflow log redacts credentials split across child output chunks', async t => {
  const { root, finish } = await workspace(t, false);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/review.mjs'), [
    'process.stdout.write("Bearer mock-");',
    'setTimeout(() => { console.log("token-value"); console.error("api_key=unpublished"); }, 30);',
  ].join('\n'));
  const output = await finish('review-list');
  assert.match(output, /已隐藏/);
  assert.doesNotMatch(output, /mock-|token-value|unpublished/);
});
