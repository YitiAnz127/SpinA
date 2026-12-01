import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { root, run, runJson } from './helpers/cli.mjs';

const demoDatabase = resolve(root, 'data/demo/spina.sqlite');
const hashDemo = async () => createHash('sha256').update(await readFile(demoDatabase)).digest('hex');

test('the demo entry point opens the bundled database without writing to it', async t => {
  const before = await hashDemo();
  const beforeStat = await stat(demoDatabase);
  const overview = await run('src/demo.mjs');
  assert.equal(overview.code, 0, overview.stderr);
  assert.match(overview.stdout, /只读/);
  assert.match(overview.stdout, /不调用模型/);
  const after = await hashDemo();
  assert.equal(after, before, '只读演示不得修改数据库内容');
  assert.equal((await stat(demoDatabase)).mtimeMs, beforeStat.mtimeMs);
});

test('deterministic metal search returns paged results with version bindings', async t => {
  const result = await runJson('src/demo.mjs', ['search', '--metals', 'Ni,Co', '--limit', '2', '--json']);
  assert.deepEqual(result.metal_elements, ['Co', 'Ni']);
  assert.equal(result.match, 'exact');
  assert.ok(result.total > 0);
  assert.ok(result.results.length <= 2);
  for (const row of result.results) {
    assert.ok(row.record_ref.paper_id);
    assert.ok(['verified', 'uncertain'].includes(row.record_ref.version));
    assert.equal(typeof row.record_ref.revision, 'number');
  }
  assert.equal(typeof result.related.total, 'number');
});

test('formula search on the demo snapshot links the reported spinel phase to its record and PDF page', async () => {
  const result=await runJson('src/demo.mjs',['search','--formula','NiCo₂O₄','--limit','100','--json']);
  assert.equal(result.formula,'NiCo₂O₄');
  const sample=result.results.find(r=>r.paper.paper_id==='SPINA-0202' && r.sample_id==='nico2o4_i600');
  assert.ok(sample); assert.ok(sample.target_phase.other_phases.length);
  assert.ok(sample.target_phase.source_pages.some(p=>p.kind==='body' && p.page>=1 && p.path.endsWith('.pdf')));
  const ref=sample.record_ref;
  const value=await runJson('src/demo.mjs',['evidence','--paper',ref.paper_id,'--sample',sample.sample_id,'--version',ref.version,
    '--revision',String(ref.revision),'--verified-at',ref.verified_at,'--field',sample.target_phase.field_path,'--json']);
  assert.deepEqual(value.fields[0].fact.evidence,sample.target_phase.evidence);
  for(const args of [['conditions','--temp-max','400'],['route','--require','退火']]) {
    const page=await runJson('src/demo.mjs',[...args,'--formula','NiCo2O4','--limit','1','--json']);
    assert.equal(page.query.formula,'NiCo2O4'); assert.ok(page.results[0].matched_phases.length);
  }
});

test('condition filtering works offline and keeps conservative semantics', async t => {
  const result = await runJson('src/demo.mjs', ['conditions', '--temp-max', '400', '--dur-min', '24', '--limit', '2', '--json']);
  assert.match(result.semantics, /字段命中不代表整条配方满足/);
  assert.equal(typeof result.field_matches, 'number');
  assert.equal(typeof result.needs_review, 'number');
  assert.equal(typeof result.unevaluable_samples, 'number');
  assert.ok(result.total >= result.results.length);
});

test('a sample can be expanded and one of its fields traced back to a stored quote', async t => {
  const search = await runJson('src/demo.mjs', ['search', '--metals', 'Ni,Co', '--limit', '1', '--json']);
  const hit = search.results[0];
  const view = await runJson('src/demo.mjs', ['sample', '--paper', hit.paper.paper_id, '--sample', hit.sample_id, '--version', hit.record_ref.version, '--json']);
  assert.equal(view.record_ref.paper_id, hit.paper.paper_id);
  const samples = view.preparation.samples;
  assert.ok(samples.length >= 1);
  const withCondition = samples.flatMap(sample => (sample.steps ?? [])
    .filter(step => (step.conditions ?? []).length)
    .map(step => ({ sample, step }))).find(Boolean);
  assert.ok(withCondition, '演示库样本应至少有一个带条件的步骤');
  const condition = withCondition.step.conditions[0];
  const fieldPath = `samples.${withCondition.sample.local_id}.steps.${withCondition.step.local_id}.conditions.${condition.name}`;
  const evidence = await runJson('src/demo.mjs', ['evidence', '--paper', hit.paper.paper_id, '--sample', hit.sample_id, '--version', hit.record_ref.version, '--field', fieldPath, '--json']);
  assert.equal(evidence.evidence_scope, 'stored_record');
  assert.ok(evidence.fields.length >= 1);
  assert.equal(evidence.fields[0].source_sample_id, withCondition.sample.local_id);
});

test('human-readable search and evidence follow-ups carry the selected database and exact revision', async t => {
  const base = resolve(root, '.runtime/tests');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(resolve(base, 'demo proof '));
  t.after(async () => {
    assert.equal(dirname(directory), base);
    await rm(directory, { recursive: true, force: true });
  });
  const database = resolve(directory, 'review copy.sqlite');
  await copyFile(demoDatabase, database);
  const searchArgs = ['search', '--metals', 'Fe,Mn', '--limit', '1', '--database', database];
  const hit = (await runJson('src/demo.mjs', [...searchArgs, '--json'])).results[0];
  const printed = await run('src/demo.mjs', searchArgs);
  assert.equal(printed.code, 0, printed.stderr);
  assert.ok(printed.stdout.includes(`--version ${hit.record_ref.version} --revision ${hit.record_ref.revision} --verified-at ${hit.record_ref.verified_at}`));
  assert.ok(printed.stdout.includes(`--database '${process.platform === 'win32' ? database.replaceAll('\\', '/') : database}'`));
  const overview = await run('src/demo.mjs', ['--database', database]);
  assert.equal(overview.code, 0, overview.stderr);
  assert.match(overview.stdout, /指定知识库/);
  assert.match(overview.stdout, /search --metals Ni,Co --limit 5 --database/);

  const selector = ['--paper', 'SPINA-0093', '--sample', 'S3', '--version', 'verified', '--database', database];
  const sample = await runJson('src/demo.mjs', ['sample', ...selector, '--json']);
  const locked = [...selector, '--revision', String(sample.record_ref.revision), '--verified-at', sample.record_ref.verified_at];
  const details = await run('src/demo.mjs', ['sample', ...locked]);
  assert.equal(details.code, 0, details.stderr);
  assert.match(details.stdout, /相 S3-P1 \[target_spinel\] MnFe2O4/);
  const field = details.stdout.match(/反查字段证据：npm run demo -- evidence .*--field (samples\.S3\.steps\.\S+)/)?.[1];
  assert.ok(field);
  assert.ok(details.stdout.includes(`--revision ${sample.record_ref.revision} --verified-at ${sample.record_ref.verified_at}`));
  const handoff = await run('src/demo.mjs', ['evidence', ...locked, '--field', field]);
  assert.equal(handoff.code, 0, handoff.stderr);
  assert.match(handoff.stdout, /库存证据 · DOI 10\.1016\/j\.apcata\.2016\.06\.031/);
  assert.match(handoff.stdout, /正文 PDF 第 2 页/);

  const stale = await run('src/demo.mjs', ['sample', ...selector, '--revision', String(sample.record_ref.revision + 1), '--verified-at', sample.record_ref.verified_at]);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /重新检索/);
  const incomplete = await run('src/demo.mjs', ['sample', ...selector, '--revision', String(sample.record_ref.revision)]);
  assert.equal(incomplete.code, 1);
  assert.match(incomplete.stderr, /--verified-at/);
});

test('unknown subcommands and missing filters fail with a readable message', async t => {
  const unknown = await run('src/demo.mjs', ['nonsense']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /未知子命令/);
  const missing = await run('src/demo.mjs', ['search']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--metals/);
  const missingCondition = await run('src/demo.mjs', ['conditions', '--limit', '1']);
  assert.equal(missingCondition.code, 1);
  assert.match(missingCondition.stderr, /至少需要温度、时长或原料/);
});
