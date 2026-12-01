import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireLock, releaseLock, heartbeat, lockStatus, readLock, lockPath } from '../src/batch-lock.mjs';
import { run } from './helpers/cli.mjs';
import { nextBatchItem, queueSelectedForRetry, reconcileQueue } from '../src/batch-recover.mjs';

async function fixture(t) {
  const base = resolve('.runtime/tests'); await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'batch-lock-'));
  t.after(async () => {
    const rel = relative(base, directory);
    assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('a second batch process is refused while the owner is alive', async t => {
  const directory = await fixture(t);
  const first = await acquireLock(directory, { instanceId: 'first', pid: 111, mode: 'distill_and_verify' });
  assert.equal(first.acquired, true);
  const second = await acquireLock(directory, { instanceId: 'second', pid: 222, alive: () => true });
  assert.equal(second.acquired, false);
  assert.equal(second.status.state, 'held');
  assert.equal(second.lock.instance_id, 'first');
  assert.equal((await readLock(directory)).instance_id, 'first');
});

test('a lock whose owner has exited is archived and replaced', async t => {
  const directory = await fixture(t);
  await acquireLock(directory, { instanceId: 'dead', pid: 999999, mode: 'distill_and_verify' });
  const next = await acquireLock(directory, { instanceId: 'next', pid: 222, alive: () => false });
  assert.equal(next.acquired, true);
  assert.equal(next.stale.lock.instance_id, 'dead');
  assert.match(next.stale.reason, /已退出/);
  const archived = JSON.parse(await readFile(`${lockPath(directory)}.stale`, 'utf8'));
  assert.equal(archived.instance_id, 'dead');
  assert.equal(archived.archived_at.length > 0, true);
  assert.equal((await readLock(directory)).instance_id, 'next');
});

test('another host is only presumed dead after its heartbeat expires', async t => {
  const directory = await fixture(t);
  const now = Date.now();
  await acquireLock(directory, { instanceId: 'remote', pid: 333, host: 'other-host', now: new Date(now) });
  const fresh = await acquireLock(directory, { instanceId: 'local', pid: 444, host: 'local-host', now: new Date(now + 60000), alive: () => false });
  assert.equal(fresh.acquired, false);
  assert.equal(fresh.status.state, 'held');
  const expired = await acquireLock(directory, { instanceId: 'local-2', pid: 445, host: 'local-host', now: new Date(now + 31 * 60000), alive: () => false });
  assert.equal(expired.acquired, true);
  assert.match(expired.stale.reason, /心跳已过期/);
});

test('lockStatus reports free, held and stale without touching the file', async t => {
  const directory = await fixture(t);
  assert.deepEqual(lockStatus(null), { state: 'free' });
  const lock = { instance_id: 'x', pid: 1, hostname: 'h', started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:00.000Z' };
  assert.equal(lockStatus(lock, { host: 'h', alive: () => true }).state, 'held');
  assert.equal(lockStatus(lock, { host: 'h', alive: () => false }).state, 'stale');
  assert.equal(lockStatus(lock, { host: 'other', now: Date.parse('2026-01-01T00:05:00.000Z') }).state, 'held');
  assert.equal(lockStatus(lock, { host: 'other', now: Date.parse('2026-02-01T00:00:00.000Z') }).state, 'stale');
});

test('heartbeat stops when the lock was replaced, and release never removes a foreign lock', async t => {
  const directory = await fixture(t);
  const first = await acquireLock(directory, { instanceId: 'first', pid: 111 });
  assert.equal(await heartbeat(directory, first.lock.instance_id), true);
  assert.equal(await heartbeat(directory, 'someone-else'), false);
  // Simulate a replaced lock (stale break by another process).
  await releaseLock(directory, 'first');
  await acquireLock(directory, { instanceId: 'second', pid: 222 });
  assert.equal(await releaseLock(directory, 'first'), false);
  assert.equal((await readLock(directory)).instance_id, 'second');
  assert.equal(await releaseLock(directory, 'second'), true);
  await assert.rejects(stat(lockPath(directory)), /ENOENT/);
});

const queue = () => [
  { paper_id: 'A', status: 'running', run_id: 'run-a' },
  { paper_id: 'B', status: 'claimed' },
  { paper_id: 'C', status: 'published' },
  { paper_id: 'D', status: 'failed', error_kind: 'network', message: 'timeout' },
  { paper_id: 'E', status: 'waiting_for_quota', resume_at: '2026-01-01T00:00:00.000Z' },
  { paper_id: 'F', status: 'waiting_for_quota', resume_at: '2030-01-01T00:00:00.000Z' },
];

test('recovery turns interrupted rows back to pending without losing the run id', () => {
  const original = queue();
  const { queue: next, report } = reconcileQueue(original, { isPublished: id => id === 'C', now: Date.parse('2026-06-01T00:00:00.000Z') });
  assert.deepEqual(report.reset_pending.sort(), ['A', 'B', 'E']);
  assert.equal(next.find(item => item.paper_id === 'A').status, 'pending');
  assert.equal(next.find(item => item.paper_id === 'A').run_id, 'run-a');
  assert.equal(next.find(item => item.paper_id === 'F').status, 'waiting_for_quota');
  assert.deepEqual(report.waiting_kept, ['F']);
  // The caller's array is not mutated; a failed write must not corrupt in-memory state.
  assert.equal(original[0].status, 'running');
});

test('a committed transaction wins over a stale queue row', () => {
  const { queue: next, report } = reconcileQueue(queue(), { isPublished: id => id === 'A', now: 0 });
  const a = next.find(item => item.paper_id === 'A');
  assert.equal(a.status, 'already_published');
  assert.match(a.message, /已有发布记录/);
  assert.deepEqual(report.already_published, ['A']);
  assert.ok(report.reset_pending.includes('B'));
});

test('reuse modes still requeue published papers, and artifacts are reported as reusable', () => {
  const { queue: next, report } = reconcileQueue([
    { paper_id: 'A', status: 'running', run_id: 'run-a' },
    { paper_id: 'B', status: 'pending', run_id: 'run-b' },
  ], { isPublished: () => true, artifactExists: (_paper, runId) => runId === 'run-b', reuseDraft: true, now: 0 });
  assert.deepEqual(report.already_published, []);
  assert.equal(next[0].status, 'pending');
  assert.deepEqual(report.reusable_artifacts, ['B:run-b']);
});

test('a queue without terminal state stays unchanged', () => {
  const { queue: next, report } = reconcileQueue([{ paper_id: 'A', status: 'already_published' }], { isPublished: () => true, now: 0 });
  assert.equal(next[0].status, 'already_published');
  assert.deepEqual(report.reset_pending, []);
  assert.deepEqual(report.already_published, []);
});

test('explicit checks re-open an already-published selection while a range resume preserves terminal rows', () => {
  const items=[{paper_id:'A',status:'already_published',revision:7,finished_at:'yesterday',run_id:'old-run'}];
  queueSelectedForRetry(items,false);
  assert.equal(items[0].status,'already_published');
  queueSelectedForRetry(items,true);
  assert.deepEqual(items,[{paper_id:'A',status:'pending',run_id:'old-run'}]);
});

test('a restored database without an advertised publication repairs the stale queue without resetting skipped papers', () => {
  const {queue,report}=reconcileQueue([
    {paper_id:'A',status:'published',revision:9,finished_at:'old',run_id:'run-a'},
    {paper_id:'B',status:'already_published',revision:3}, {paper_id:'C',status:'published_uncertain'},
    {paper_id:'D',status:'skipped'},
  ],{isPublished:()=>false});
  assert.deepEqual(report.reset_pending,['A','B','C']);
  assert.ok(queue.slice(0,3).every(item=>item.status==='pending' && item.revision===undefined && item.finished_at===undefined));
  assert.equal(queue[0].run_id,'run-a'); assert.equal(queue[3].status,'skipped');
});

test('restart honors saved wait deadlines and prioritizes runnable papers', () => {
  const early = { paper_id: 'B', status: 'waiting_for_network', resume_at: '2026-01-01T01:00:00Z' };
  const later = { paper_id: 'A', status: 'waiting_for_quota', resume_at: '2026-01-02T01:00:00Z' };
  const ready = { paper_id: 'C', status: 'waiting_for_network', resume_at: '2025-12-31T01:00:00Z', error_kind: 'network' };
  for (const explicit of [true, false]) {
    const rows = structuredClone([later, early, ready]);
    queueSelectedForRetry(rows, explicit, false, Date.parse('2026-01-01T00:00:00Z'));
    assert.deepEqual(rows, [later, early, { paper_id: 'C', status: 'pending' }]);
    assert.equal(nextBatchItem(rows, {}).paper_id, 'C');
    rows[2].status = 'running';
    assert.equal(nextBatchItem(rows, { C: 'preparing' }).paper_id, 'B');
    assert.equal(nextBatchItem(rows, { B: 'waiting_for_network', C: 'preparing' }).paper_id, 'A');
  }
  const rows = [{ paper_id: 'A', status: 'checked' }];
  queueSelectedForRetry(rows, false, true);
  assert.equal(rows[0].status, 'checked');
  queueSelectedForRetry(rows, false, false);
  assert.equal(rows[0].status, 'pending');
});

test('recovery previews without writing and applied recovery clears stale activity', async t => {
  const directory = await fixture(t);
  await cp(resolve('src'), join(directory, 'src'), { recursive: true });
  const entry = join(directory, 'src/batch.mjs');
  const batch = join(directory, 'data/distillation/batch');
  const job = join(batch, 'jobs/example');
  const args = ['--recover', '--job', 'example'];
  const empty = await run(entry, [...args, '--dry-run']);
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).total, 0);
  await assert.rejects(stat(batch), { code: 'ENOENT' });
  await mkdir(job, { recursive: true });
  const db = new DatabaseSync(join(directory, 'data/distillation/spina.sqlite'));
  try {
    db.exec('CREATE TABLE papers(paper_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)');
    db.prepare('INSERT INTO papers VALUES (?, ?)').run('A', JSON.stringify({ revision: 3 }));
  } finally { db.close(); }
  const queued = JSON.stringify([{ paper_id: 'A', status: 'running', run_id: 'run-a' }]);
  const stale = JSON.stringify({ status: 'running', active_papers: { A: 'verify' }, current_paper: 'A',
    current_stage: 'verify', run_id: 'run-a', mode: 'check_existing_drafts' });
  await writeFile(join(job, 'queue.json'), queued);
  await writeFile(join(job, 'state.json'), stale);
  const preview = await run(entry, [...args, '--dry-run']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).reset_pending, ['A']);
  assert.equal(await readFile(join(job, 'queue.json'), 'utf8'), queued);
  assert.equal(await readFile(join(job, 'state.json'), 'utf8'), stale);
  const applied = await run(entry, args);
  assert.equal(applied.code, 0, applied.stderr);
  const state = JSON.parse(await readFile(join(job, 'state.json'), 'utf8'));
  assert.deepEqual(state.counts, JSON.parse(preview.stdout).counts);
  assert.equal(state.status, 'recovered');
  assert.equal(state.current_paper, null);
  assert.equal(state.current_stage, null);
  assert.deepEqual(state.active_papers, {});
  assert.equal(state.run_id, undefined);
  assert.equal(JSON.parse(await readFile(join(job, 'queue.json'), 'utf8'))[0].run_id, 'run-a');
});

test('named jobs observe the shared writer lock and read their own state snapshot', async t => {
  const directory = await fixture(t);
  await cp(resolve('src'), join(directory, 'src'), {recursive:true});
  const queues = join(directory, 'data/distillation/batch');
  await acquireLock(queues, {jobId:'first', mode:'test', pid:process.pid});
  const job = join(queues, 'jobs/second');
  await mkdir(job, {recursive:true});
  await writeFile(join(job,'state.json'), JSON.stringify({status:'waiting_for_quota'}));
  const entry = join(directory, 'src/batch.mjs');
  const status = await run(entry, ['--status','--job','second']);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /job first/);
  assert.match(status.stdout, /waiting_for_quota/);
  const recovery = await run(entry, ['--recover','--job','second']);
  assert.equal(recovery.code, 1);
  assert.match(recovery.stderr, /拒绝恢复/);
  await assert.rejects(stat(join(job,'queue.json')), /ENOENT/);
});

test('the new catalog dry run finds archived sources, skips unverified body files and never creates a queue', async t => {
  const directory = await fixture(t);
  await cp(resolve('src'), join(directory, 'src'), { recursive: true });
  const catalog = join(directory, 'data/literature/new-500');
  for (const folder of ['fulltext', 'supplement']) await mkdir(join(catalog, folder), { recursive: true });
  await mkdir(join(directory, 'data/paper'), { recursive: true });
  const makeEntry = (number, selected = true) => ({ paper_id: `NEW-${number}`, doi: `10.1234/${number}`, title: `Paper ${number}`, selected });
  const [ready, toVerify, missing, candidate] = [makeEntry('0001'), makeEntry('0002'), makeEntry('0003'), makeEntry('0901', false)];
  await writeFile(join(catalog, 'metadata.jsonl'), [ready, toVerify, missing, candidate].map(row => JSON.stringify(row)).join('\n'));
  await writeFile(join(catalog, 'acquisition_ledger.jsonl'), [{ ...ready, fulltext_status: '此次下载',
    fulltext_local_path: 'C:\\old-workspace\\fulltext\\10.1234_0001.pdf', si_status: '此次下载',
    si_local_path: 'C:\\old-workspace\\supplement\\10.1234_0001_SI_s001.pdf' },
  { ...toVerify, fulltext_status: '待核验' }].map(row => JSON.stringify(row)).join('\n'));
  await writeFile(join(catalog, 'fulltext/10.1234_0001.pdf'), '%PDF-1.7 body');
  await writeFile(join(catalog, 'supplement/10.1234_0001_SI_s001.pdf'), '%PDF-1.7 SI');
  await writeFile(join(directory, 'data/paper/10.1234_0002.pdf'), '%PDF-1.7 abstract');
  const entry = join(directory, 'src/batch.mjs');
  const result = await run(entry, ['--catalog', 'new-500', '--after', 'NEW-0000', '--dry-run']);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.counts, { ready: 1, already_published: 0, source_unavailable: 2 });
  assert.deepEqual(report.items[0].sources.map(source => source.kind), ['body', 'si']);
  assert.match(report.items[1].message, /待核验/);
  const single = await run(entry, ['--only', 'NEW-0001', '--dry-run']);
  assert.equal(single.code, 0, single.stderr);
  assert.deepEqual(JSON.parse(single.stdout).items.map(item => item.paper_id), ['NEW-0001']);
  const rejected = await run(entry, ['--only', 'NEW-0901', '--dry-run']);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /不在主清单/);
  await assert.rejects(stat(join(directory, 'data/distillation')), { code: 'ENOENT' });
});

test('batch rejects unrecognized and duplicate options before starting work', async () => {
  const typo = await run('src/batch.mjs', ['--status', '--dry-runn']);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /dry-runn/);
  const duplicate = await run('src/batch.mjs', ['--status', '--job', 'first', '--job', 'second']);
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /重复.*--job/);
});
