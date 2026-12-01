import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { ExperimentStore } from '../src/distillation/store.ts';
import { ResearchStore } from '../src/research/store.ts';
import { newInvestigation, planMeasurement, recordMeasurement } from '../src/research/investigation.ts';
import { root, run, runJson } from './helpers/cli.mjs';

const fixtureRecord = () => ({
  schema_version: 1,
  paper: { paper_id: 'BK-1', doi: '10.1234/bk', title: 'Backup fixture' },
  revision: 1, verified_at: '2026-10-01T00:00:00.000Z', verified_by: 'fixture',
  sources: [{ id: 'src_1', path: 'data/paper/fixture.pdf', kind: 'body', page_count: 3, empty_text_pages: [] }],
  draft: { assessment: 'original_experiments', notes: [], samples: [{ local_id: 'S1', name: 'NiFe2O4' }, { local_id: 'S2', name: 'CoFe2O4' }] },
  verification: { source_identity: 'confirmed', coverage: 'complete', samples: [], issues: [], notes: [] },
  match_entries: [{ sample_local_id: 'S1', phase_local_id: 'P1', metal_elements: ['Fe', 'Ni'], element_key: 'Fe|Ni', material_state: 'as_prepared' }],
});

async function fixture(t) {
  const base = resolve(root, '.runtime/tests'); await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'backup-'));
  const sourceRoot = join(directory, 'source');
  await mkdir(sourceRoot, { recursive: true });
  const store = await ExperimentStore.open(sourceRoot);
  try { store.publish(fixtureRecord(), store.getPaperState('BK-1')); }
  finally { store.close(); }
  const research = await ResearchStore.open(sourceRoot);
  try {
    research.saveArtifact({
      schema_version: 1, artifact_id: 'mat_fixture', kind: 'material_identity', provenance: 'deterministic_analysis',
      created_at: '2026-10-01T00:00:00.000Z', inputs: [{ paper_id: 'BK-1' }], warnings: [], unresolved: [], data: { formula: 'NiFe2O4' },
    });
  } finally { research.close(); }
  t.after(async () => {
    const rel = relative(base, directory);
    assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  });
  const database = join(sourceRoot, 'data/distillation/spina.sqlite');
  return { directory, database, relativeDatabase: relative(root, database).split('\\').join('/') };
}

test('a light backup captures a consistent snapshot with counts and digests', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'light');
  const result = await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output]);
  assert.equal(result.code, 0, result.stderr);
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'light');
  assert.equal(manifest.database.counts.papers, 1);
  assert.equal(manifest.database.digest.samples, 2);
  assert.equal(manifest.database.digest.match_entries, 1);
  assert.equal(manifest.database.sha256.length, 64);
  assert.equal(manifest.artifacts.included, false);
  assert.deepEqual(manifest.excluded.includes('.env'), true);
  const verify = await run('src/backup.mjs', ['--verify', output]);
  assert.equal(verify.code, 0, verify.stderr);
  assert.match(verify.stdout, /校验通过/);
});

test('an existing backup directory is never overwritten', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'fixed');
  assert.equal((await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output])).code, 0);
  const before = await readFile(join(output, 'manifest.json'), 'utf8');
  const second = await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output]);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /不覆盖上一份备份/);
  assert.equal(await readFile(join(output, 'manifest.json'), 'utf8'), before);
});

test('a tampered backup fails verification instead of being restored', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'tampered');
  assert.equal((await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output])).code, 0);
  const db = new DatabaseSync(join(output, 'spina.sqlite'));
  try { db.exec("UPDATE papers SET record_json = '{}' WHERE paper_id = 'BK-1'"); }
  finally { db.close(); }
  const verify = await run('src/backup.mjs', ['--verify', output]);
  assert.equal(verify.code, 1);
  assert.match(verify.stdout, /摘要不符|计数不符|知识摘要不符/);
  const machineReport = await run('src/backup.mjs', ['--verify', output, '--json']);
  assert.equal(machineReport.code, 1);
  assert.equal(JSON.parse(machineReport.stdout).ok, false);
  const restore = await run('src/backup.mjs', ['--restore', output, '--to', join(directory, 'restored-bad')]);
  assert.equal(restore.code, 1);
  assert.match(restore.stderr, /拒绝恢复/);
  await assert.rejects(stat(join(directory, 'restored-bad', 'data/distillation/spina.sqlite')), /ENOENT/);
});

test('archive PDFs and named batch queues round-trip through a full backup', async t => {
  const { directory, database } = await fixture(t);
  const sourceRoot = join(directory, 'source');
  const pdf = 'data/literature/new-500/supplement/fixture.pdf';
  await mkdir(join(sourceRoot, 'data/literature/new-500/supplement'), { recursive: true });
  await writeFile(join(sourceRoot, pdf), '%PDF-1.7 archived fixture');
  const db = new DatabaseSync(database);
  try {
    const record = JSON.parse(db.prepare('SELECT record_json FROM papers WHERE paper_id = ?').get('BK-1').record_json);
    record.sources.push({ id: 'src_2', kind: 'si', path: pdf, page_count: 1, empty_text_pages: [] });
    db.prepare('UPDATE papers SET record_json = ? WHERE paper_id = ?').run(JSON.stringify(record), 'BK-1');
  } finally { db.close(); }
  const job = 'data/distillation/batch/jobs/new-500';
  await mkdir(join(sourceRoot, job), { recursive: true });
  await writeFile(join(sourceRoot, job, 'queue.json'), '[{"paper_id":"NEW-0001","status":"pending"}]');
  const output = join(directory, 'archive-backup');
  const created = await run('src/backup.mjs', ['--database', database, '--output', output, '--include-sources']);
  assert.equal(created.code, 0, created.stderr);
  const target = join(directory, 'archive-restore');
  const restored = await run('src/backup.mjs', ['--restore', output, '--to', target]);
  assert.equal(restored.code, 0, restored.stderr);
  assert.equal(await readFile(join(target, pdf), 'utf8'), '%PDF-1.7 archived fixture');
  assert.match(await readFile(join(target, job, 'queue.json'), 'utf8'), /NEW-0001/);
});

test('force restore rejects an existing SQLite journal before overwriting the database', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'journal-backup');
  assert.equal((await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output])).code, 0);
  const target = join(directory, 'restore-with-journal');
  await mkdir(join(target, 'data/distillation'), { recursive: true });
  const targetDb = join(target, 'data/distillation/spina.sqlite');
  await writeFile(targetDb, 'existing work database');
  await writeFile(`${targetDb}-wal`, 'existing WAL');
  const restored = await run('src/backup.mjs', ['--restore', output, '--to', target, '--force']);
  assert.equal(restored.code, 1);
  assert.match(restored.stderr, /日志/);
  assert.equal(await readFile(targetDb, 'utf8'), 'existing work database');
});

test('restoring into an empty directory reproduces the stored knowledge', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'restore-source');
  assert.equal((await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output])).code, 0);
  const target = join(directory, 'restored');
  const result = await run('src/backup.mjs', ['--restore', output, '--to', target]);
  assert.equal(result.code, 0, result.stderr);
  const restoredDatabase = join(target, 'data/distillation/spina.sqlite');
  const store = await ExperimentStore.openReadOnly(restoredDatabase);
  try {
    const digest = store.digest();
    const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
    assert.equal(digest.sha256, manifest.database.digest.sha256);
    assert.equal(digest.counts.papers, 1);
    assert.equal(digest.samples, 2);
    assert.equal(store.getPaper('BK-1').draft.samples.length, 2);
  } finally { store.close(); }
});

test('restore refuses to overwrite an existing work database without --force', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'restore-guard');
  assert.equal((await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output])).code, 0);
  const target = join(directory, 'occupied');
  await mkdir(join(target, 'data/distillation'), { recursive: true });
  await writeFile(join(target, 'data/distillation/spina.sqlite'), 'not a database');
  const result = await run('src/backup.mjs', ['--restore', output, '--to', target]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /拒绝覆盖/);
  assert.equal(await readFile(join(target, 'data/distillation/spina.sqlite'), 'utf8'), 'not a database');
});

test('a full package includes the research workspace and restores it', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'full-with-research');
  const result = await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output, '--full']);
  assert.equal(result.code, 0, result.stderr);
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.research.included, true);
  assert.equal(manifest.research.counts.artifacts, 1);
  assert.equal((await run('src/backup.mjs', ['--verify', output])).code, 0);
  const target = join(directory, 'restored-with-research');
  const restored = await run('src/backup.mjs', ['--restore', output, '--to', target]);
  assert.equal(restored.code, 0, restored.stderr);
  const research = await ResearchStore.openFile(join(target, 'data/research/research.sqlite'), true);
  try { assert.equal(research.counts().artifacts, 1); }
  finally { research.close(); }
});

test('a light package stays knowledge-only and does not claim research artifacts', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const output = join(directory, 'light-only');
  assert.equal((await run('src/backup.mjs', ['--database', relativeDatabase, '--output', output])).code, 0);
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.research.included, false);
  await assert.rejects(stat(join(output, 'research.sqlite')), /ENOENT/);
});

async function withMeasurement(t, filename = 'instrument.csv') {
  const f = await fixture(t);
  const external = await mkdtemp(join(tmpdir(), 'spina-instrument-'));
  t.after(() => rm(external,{recursive:true,force:true}));
  const raw_file = join(external, filename), bytes = 'sample,value\ncontrol,310\ntest,295\n';
  await writeFile(raw_file, bytes);
  await writeFile(join(external,'unrelated.txt'), 'private neighboring file');
  const source = join(f.directory, 'source'), research = await ResearchStore.open(source);
  try {
    const state = newInvestigation(research, {question:'fixture',metric:'η10',budget:1,candidates:[{
      ref:{paper_id:'BK-1',version:'verified',revision:1,verified_at:fixtureRecord().verified_at},samples:['S1','S2'],doi:'',reason:'fixture',
    }]});
    const plan = {metric:'η10',protocol:'instrument A',conditions:'same',prediction:{
      control:'control',treatment:'test',direction:'decrease',tolerance:0,unit:'mV',
    }};
    const reading = {control:'control',treatment:'test',metric:'η10',unit:'mV',protocol:plan.protocol,
      actual_conditions:plan.conditions,control_value:310,treatment_value:295,raw_file};
    for (let i=0;i<2;i++) {
      const next = planMeasurement(research,state.id,plan).measurements.at(-1);
      await recordMeasurement(research,state.id,next.id,reading);
    }
    return {...f, source, raw_file, bytes, state:research.getInvestigation(state.id)};
  } finally { research.close(); }
}

test('full backups rebind an external registered file in the restored campaign, carry no neighboring files, and can be backed up again',async t=>{
  const f=await withMeasurement(t);
  const env={...process.env,SPINA_RESEARCH_DB:'missing-session-override.sqlite'};
  const backup=await runJson('src/backup.mjs',['--root',f.source,'--full','--output','package','--json'],{env});
  const inventory=backup.manifest.research.measurements;
  assert.equal(inventory.reference_count,2);
  assert.equal(inventory.files.length,1);
  const [file]=inventory.files;
  assert.equal(file.sha256,f.state.measurements[0].result.sha256);
  assert.deepEqual(await readdir(join(backup.output,'measurements')),[file.sha256+'.csv']);
  assert.equal(await readFile(join(backup.output,file.path),'utf8'),f.bytes);
  assert.equal(await readFile(f.raw_file,'utf8'),f.bytes);
  await rm(f.raw_file);
  assert.equal((await runJson('src/backup.mjs',['--verify',backup.output,'--json'])).ok,true);
  const restoredDir=join(f.directory,'recovered');
  const restored=await runJson('src/backup.mjs',['--restore',backup.output,'--to',restoredDir,'--json']);
  assert.ok(restored.ok);
  const research=await ResearchStore.openFile(join(restoredDir,'data/research/research.sqlite'),true);
  try {
    const state=research.getInvestigation(f.state.id), restoredFile=join(restoredDir,'data/research',file.path);
    assert.equal(state.revision,f.state.revision);
    for (const [i,step] of state.measurements.entries()){
      assert.equal(step.result.input.raw_file,restoredFile);
      assert.equal(await readFile(step.result.input.raw_file,'utf8'),f.bytes);
      assert.deepEqual({...step.result,input:{...step.result.input,raw_file:f.raw_file}},f.state.measurements[i].result);
    }
  } finally {research.close();}
  const again=await runJson('src/backup.mjs',['--root',restoredDir,'--full','--output','package2','--json'],{env});
  assert.deepEqual(again.manifest.research.measurements,inventory);
  const original=await ResearchStore.openFile(join(backup.output,'research.sqlite'),true);
  try{assert.equal(original.getInvestigation(f.state.id).measurements[0].result.input.raw_file,f.raw_file);}
  finally{original.close();}
});

test('tampered or omitted raw files block a restore; a legacy archive warns about historical path-only receipts',async t=>{
  const f=await withMeasurement(t);
  const packagePath=join(f.directory,'checked');
  const params=['--database',f.database,'--full','--output',packagePath,'--json'];
  const {manifest}=await runJson('src/backup.mjs',params);
  const raw=join(packagePath,manifest.research.measurements.files[0].path);
  await writeFile(raw,'changed');
  assert.equal((await run('src/backup.mjs',['--verify',packagePath])).code,1);
  const refused=join(f.directory,'refused');
  assert.equal((await run('src/backup.mjs',['--restore',packagePath,'--to',refused])).code,1);
  await assert.rejects(stat(refused),{code:'ENOENT'});
  await rm(raw);
  delete manifest.research.measurements;
  await writeFile(join(packagePath,'manifest.json'),JSON.stringify(manifest));
  assert.equal((await run('src/backup.mjs',['--verify',packagePath])).code,1);
  manifest.schema_version=1;
  await writeFile(join(packagePath,'manifest.json'),JSON.stringify(manifest));
  await rm(f.raw_file);
  const legacy=await runJson('src/backup.mjs',['--verify',packagePath,'--json']);
  assert.equal(legacy.ok,true);assert.match(legacy.warnings.join(' '),/旧版.*原路径/);
  const restored=await runJson('src/backup.mjs',['--restore',packagePath,'--to',refused,'--json']);
  assert.equal(restored.ok,true);assert.deepEqual(restored.warnings,legacy.warnings);
  const target=join(f.directory,'missing-source');
  assert.equal((await run('src/backup.mjs',['--database',f.database,'--full','--output',target])).code,1);
  await assert.rejects(stat(target),{code:'ENOENT'});
  assert.equal((await run('src/backup.mjs',['--database',f.database,'--output',target])).code,0);
});

test('a registered credential-shaped source is never collected into a full package',async t=>{
  const f=await withMeasurement(t,'.env');
  const output=join(f.directory,'protected');
  const result=await run('src/backup.mjs',['--database',f.database,'--full','--output',output]);
  assert.equal(result.code,1);assert.match(result.stderr,/实测原件/);
  await assert.rejects(stat(output),{code:'ENOENT'});
});

test('the recovery drill proves backup, verify, restore and re-verify in one run', async t => {
  const { directory, relativeDatabase } = await fixture(t);
  const result = await run('src/backup.mjs', ['--database', relativeDatabase, '--drill', '--output', join(directory, 'drill-backup')], { timeout: 120000 });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /1\/4 备份完成/);
  assert.match(result.stdout, /2\/4 备份校验通过/);
  assert.match(result.stdout, /3\/4 恢复/);
  assert.match(result.stdout, /4\/4 重复校验通过/);
  assert.match(result.stdout, /演练成功/);
  const manifest = JSON.parse(await readFile(join(directory, 'drill-backup', 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'full');
});

test('full backup binds runs to the selected database and requires its inventory on restore', async t => {
  const { directory, database } = await fixture(t);
  const output = join(directory, 'selected');
  await writeFile(join(database, '../runs/from-selected.json'), '{}');
  assert.equal((await run('src/backup.mjs', ['--database', database, '--output', output, '--full'])).code, 0);
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.artifacts.files.map(f => f.path), ['runs/from-selected.json']);
  await rm(join(output, 'artifacts.json'));
  assert.equal((await run('src/backup.mjs', ['--restore', output, '--to', join(directory, 'dest')])).code, 1);
  manifest.artifacts.files[0].path = 'runs/../../escaped.json';
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(join(output, 'artifacts.json'), JSON.stringify({ files: manifest.artifacts.files }));
  const result = await run('src/backup.mjs', ['--restore', output, '--to', join(directory, 'dest')]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /路径无效/);
});
