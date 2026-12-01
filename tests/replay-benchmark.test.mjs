import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run, runJson } from './helpers/cli.mjs';
import { runReplayBenchmark } from '../src/research/replay-benchmark.ts';
import { commitReplayChoice, revealReplayChoice, startResearchReplay } from '../src/research/replay.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'spina-benchmark-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const csvPath = join(root, 'synthetic.csv');
  const data = [
    'metal_initial_conc,metal_mmol,K2CO3_initial_conc,rate,precipitation_order,FeCl3,XRD,singlephase',
    '0.9,1.3,0.1,1,0,0,,TRUE', '0.9,1.3,0.1,1,0,1,,FALSE',
    '0.1,0.7,0.2,2,1,0,,FALSE', '0.3,1.1,0.4,3,0,1,,FALSE', '2.5,2.1,0.5,4,1,1,,TRUE',
  ].join('\n');
  writeFileSync(csvPath, data);
  return { root, csvPath, data, directory: join(root, 'benchmark'), seeds: [1, 2, 3], budget: 2 };
}

function manualRun(f, runPath, seed, observations, budget = f.budget) {
  const view = startResearchReplay({ runPath, seed, csvPath: f.csvPath, budget });
  for (let i = 0; i < observations; i++) {
    commitReplayChoice(runPath, { round: i + 1, candidateId: view.candidates[i].candidate_id, reason: 'Synthetic manual choice', probability: 0.5 });
    revealReplayChoice(runPath, { round: i + 1, csvPath: f.csvPath });
  }
  return runPath;
}

test('concurrent starters publish one complete SQLite campaign without hard links', async t => {
  const f = fixture(t);
  const path = join(f.root, 'new', 'race.sqlite');
  const args = ['start', '--csv', f.csvPath, '--run', path, '--seed', '7', '--budget', '2'];
  const [a, b] = await Promise.all([runJson('src/replay.mjs', args), runJson('src/replay.mjs', args)]);
  assert.deepEqual(a, b);
  assert.equal(a.candidates.length, 4);
  const conflict = await run('src/replay.mjs', [...args.slice(0, -1), '3']);
  assert.equal(conflict.code, 1);
  assert.equal((await runJson('src/replay.mjs', ['status', '--run', path])).budget, 2);
});

test('the CLI benchmarks paired trajectories, preserves censored first hits and reuses completed observations', async t => {
  const f = fixture(t);
  writeFileSync(f.csvPath, f.data.replaceAll('TRUE', 'FALSE'));
  const args = ['benchmark', '--csv', f.csvPath, '--dir', f.directory, '--seeds', '3, 1,2', '--budget', '2'];
  const first = await runJson('src/replay.mjs', args);
  assert.deepEqual(first.protocol.seeds, [1, 2, 3]);
  assert.deepEqual(first.source.observation_rows, 5);
  assert.deepEqual(first.source.condition_groups, 4);
  assert.equal(first.trajectories.length, 3);
  assert.deepEqual(first.comparisons.adaptive_minus_random.per_seed.map(x => x.cumulative_hits_difference), [[0, 0], [0, 0], [0, 0]]);
  assert.equal(first.comparisons.adaptive_minus_random.ties, 3);
  assert.equal(first.resources.builtin_observations, 12);
  assert.equal(first.resources.previously_saved_builtin_observations, 0);
  for (const row of first.trajectories) {
    assert.equal(row.random.first_hit_round, null);
    assert.equal(row.adaptive.first_hit_round, null);
    assert.deepEqual(row.random.cumulative_hits, [0, 0]);
    assert.ok(existsSync(row.adaptive.run_path));
    assert.equal(row.manual, null);
  }
  assert.equal(first.comparisons.manual_minus_random, null);
  assert.deepEqual(JSON.parse(readFileSync(first.report_path)), first);
  const repeat = await runJson('src/replay.mjs', args);
  assert.deepEqual(repeat.comparisons, first.comparisons);
  assert.equal(repeat.resources.previously_saved_builtin_observations, 12);
  assert.equal(repeat.report_path, first.report_path);
  for (const seeds of ['1,1', '1,,2', '1,1.2', '0x5']) {
    const bad = await run('src/replay.mjs', ['benchmark', '--csv', f.csvPath, '--dir', f.directory, '--budget', '2', '--seeds', seeds]);
    assert.equal(bad.code, 1);
  }
});

test('manual trajectories compare on their shared subset; differences and win/tie/loss follow final hit counts', async t => {
  const f = fixture(t);
  const one = manualRun(f, join(f.root, 'one.sqlite'), 1, 2);
  const three = manualRun(f, join(f.root, 'three.sqlite'), 3, 2);
  const report = await runJson('src/replay.mjs', ['benchmark', '--csv', f.csvPath, '--dir', f.directory, '--seeds', '1,2,3',
    '--budget', '2', '--manual', one, '--manual', three]);
  assert.deepEqual(report.seeds_without_manual, [2]);
  assert.deepEqual(report.comparisons.manual_minus_random.paired_seeds, [1, 3]);
  assert.deepEqual(report.comparisons.manual_minus_adaptive.paired_seeds, [1, 3]);
  assert.equal(report.resources.imported_manual_observations, 4);
  assert.equal(report.resources.imported_manual_model_calls, null);
  for (const [comparison, left, right] of [
    ['adaptive_minus_random', 'adaptive', 'random'], ['manual_minus_random', 'manual', 'random'], ['manual_minus_adaptive', 'manual', 'adaptive'],
  ]) {
    const pairs = report.trajectories.filter(r => r[left] && r[right]);
    const summary = report.comparisons[comparison];
    const deltas = pairs.map(r => r[left].hits - r[right].hits);
    assert.deepEqual(summary.per_seed.map(r => r.hits_difference), deltas);
    assert.deepEqual([summary.wins,summary.ties,summary.losses],
      [deltas.filter(d => d > 0).length, deltas.filter(d => d === 0).length, deltas.filter(d => d < 0).length]);
    assert.deepEqual(summary.mean_curve.map(r => r.left_mean_hits), [0, 1].map(i =>
      pairs.reduce((sum, r) => sum + r[left].cumulative_hits[i], 0) / pairs.length));
  }
});

test('manual data version, policy, seed, budget, source outcomes and completion must match', t => {
  const f = fixture(t);
  const path = manualRun(f, join(f.root, 'partial.sqlite'), 1, 1);
  const bench = (...manualRunPaths) => runReplayBenchmark({ ...f, manualRunPaths });
  assert.throws(() => bench(path), /已完成/);
  const otherSeed = manualRun(f, join(f.root, 'different-seed.sqlite'), 9, 2);
  assert.throws(() => bench(otherSeed), /种子/);
  const otherBudget = manualRun(f, join(f.root, 'different-budget.sqlite'), 1, 1, 1);
  assert.throws(() => bench(otherBudget), /预算/);
  const complete = manualRun(f, join(f.root, 'completed.sqlite'), 1, 2);
  assert.throws(() => bench(complete, complete), /多份/);
  writeFileSync(f.csvPath, f.data + '\n');
  assert.throws(() => bench(complete), /SHA-256/);
  writeFileSync(f.csvPath, f.data);
  assert.equal(existsSync(f.directory), false);
  const db = new DatabaseSync(complete);
  db.prepare("UPDATE replay_rounds SET result_json=json_set(result_json,'$.xrd','tampered') WHERE round=1").run();
  db.close();
  assert.throws(() => bench(complete), /查表结果/);
  const report = bench();
  assert.throws(() => bench(report.trajectories[0].adaptive.run_path), /manual/);
});

test('benchmark rejects a changed cached baseline instead of publishing a new report', t => {
  const f = fixture(t);
  const first = runReplayBenchmark(f);
  const before = readFileSync(first.report_path);
  const db = new DatabaseSync(first.trajectories[0].random.run_path);
  db.exec("UPDATE replay_rounds SET result_json=json_set(result_json,'$.xrd','changed') WHERE round=1");
  db.close();
  assert.throws(() => runReplayBenchmark(f), /查表结果/);
  assert.deepEqual(readFileSync(first.report_path), before);
});

test('verify checks the full condition pool and revealed rows, including during a pending round', async t => {
  const f = fixture(t);
  const path = join(f.root, 'pending.sqlite');
  const view = startResearchReplay({ runPath: path, seed: 1, csvPath: f.csvPath, budget: 2 });
  commitReplayChoice(path, { round: 1, candidateId: view.candidates[0].candidate_id, probability: 0.5, reason: 'first' });
  const verify = ['verify', '--run', path, '--csv', f.csvPath];
  const checked = await runJson('src/replay.mjs', verify);
  assert.equal(checked.status, 'awaiting_reveal');
  assert.equal(checked.verified_conditions, 4);
  assert.equal(checked.verified_observations, 0);
  assert.equal('candidates' in checked, false);
  revealReplayChoice(path, { round: 1, csvPath: f.csvPath });
  assert.equal((await runJson('src/replay.mjs', verify)).verified_observations, 1);
  const db = new DatabaseSync(path);
  db.prepare("UPDATE replay_candidates SET conditions=json_set(conditions,'$.rate',999) WHERE candidate_id=?")
    .run(view.candidates[1].candidate_id);
  db.close();
  const invalid = await run('src/replay.mjs', verify);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /候选条件/);
});
