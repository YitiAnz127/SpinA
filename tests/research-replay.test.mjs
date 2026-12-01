import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run } from './helpers/cli.mjs';
import { registerReplayTools } from '../src/replay-tools.ts';
import {
  startResearchReplay, getResearchReplayStatus, commitReplayChoice, revealReplayChoice,
  runRandomReplay, runAdaptiveReplay,
} from '../src/research/replay.ts';

// Invented conditions and phase labels exercise the format without redistributing author data.
const header = 'metal_initial_conc,metal_mmol,K2CO3_initial_conc,rate,precipitation_order,FeCl3,destination,XRD,singlephase';
const measurements = [
  '1,1.2,0.1,2,0,0,batch-private-a,"phase-a,phase-b",FALSE',
  '1.0,1.20,0.10,2.0,0,1,batch-private-b,phase-c,TRUE',
  '1.0,1.20,0.10,4,0,1,batch-private-c,phase-d,TRUE',
  '3,1.2,0.1,4,1,1,batch-private-d,phase-e,TRUE',
  '3,2.2,0.2,4,1,0,batch-private-e,phase-f,FALSE',
];
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spina-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const csvPath = join(dir, 'private.csv');
  writeFileSync(csvPath, '\uFEFF' + [header, ...measurements].join('\r\n'));
  return { dir, csvPath, runPath: join(dir, 'run.sqlite'), seed: 123, budget: 3 };
}

test('public pool groups numeric-equivalent conditions and withholds every hidden label', t => {
  const options = fixture(t);
  const initial = startResearchReplay(options);
  assert.equal(initial.candidates.length, 4);
  assert.equal(initial.next_round, 1);
  assert.equal(initial.metrics.observations, 0);
  const view = JSON.stringify(initial.candidates);
  for (const secret of ['destination', 'FeCl3', 'XRD', 'singlephase', 'batch-private-', 'phase-'])
    assert.equal(view.includes(secret), false);
  assert.equal(readFileSync(options.runPath).includes('batch-private-'), false);
  assert.equal(readFileSync(options.runPath).includes('phase-'), false);
  const candidate = initial.candidates[0];
  assert.equal(Object.keys(candidate.conditions).length, 5);
  const choice = { round: 1, candidateId: candidate.candidate_id, probability: 0.7, reason: '冻结首轮预测' };
  const committed = commitReplayChoice(options.runPath, choice);
  assert.equal(committed.outcome, null);
  assert.deepEqual(commitReplayChoice(options.runPath, choice), committed);
  assert.throws(() => commitReplayChoice(options.runPath, { ...choice, probability: 0.8 }));
  assert.throws(() => commitReplayChoice(options.runPath, { ...choice, round: 2 }));
  assert.equal(getResearchReplayStatus(options.runPath).status, 'awaiting_reveal');
  assert.deepEqual(startResearchReplay(options).history, [committed]);
  assert.equal(getResearchReplayStatus(options.runPath).candidates.length, 3);
  assert.throws(() => revealReplayChoice(options.runPath, { round: 2, csvPath: options.csvPath }));
  const revealed = revealReplayChoice(options.runPath, { round: 1, csvPath: options.csvPath });
  assert.equal(typeof revealed.outcome.single_phase, 'boolean');
  assert.ok(revealed.outcome.xrd.startsWith('phase-'));
  assert.ok([0, 1].includes(revealed.outcome.fecl3_flag));
  assert.deepEqual(revealReplayChoice(options.runPath, { round: 1, csvPath: options.csvPath }), revealed);
  assert.equal(commitReplayChoice(options.runPath, choice).outcome, null);
  assert.throws(() => commitReplayChoice(options.runPath, { ...choice, round: 2 }));
  assert.equal(getResearchReplayStatus(options.runPath).metrics.observations, 1);
});

test('an invalid input, changed source or wrong database cannot advance a run', t => {
  const f = fixture(t);
  const initial = startResearchReplay(f);
  const choice = { round: 1, candidateId: initial.candidates[0].candidate_id, probability: 0.5, reason: '首轮' };
  assert.throws(() => commitReplayChoice(f.runPath, { ...choice, probability: -1 }));
  assert.throws(() => commitReplayChoice(f.runPath, { ...choice, candidateId: 'nonexistent' }));
  assert.throws(() => startResearchReplay({ ...f, seed: 124 }));
  commitReplayChoice(f.runPath, choice);
  writeFileSync(f.csvPath, [header, ...measurements.slice(1)].join('\n'));
  assert.throws(() => revealReplayChoice(f.runPath, { round: 1, csvPath: f.csvPath }));
  assert.equal(getResearchReplayStatus(f.runPath).status, 'awaiting_reveal');
  const other = join(f.dir, 'work.sqlite');
  const db = new DatabaseSync(other);
  db.exec('CREATE TABLE evidence (id INTEGER PRIMARY KEY); INSERT INTO evidence VALUES (1)');
  db.close();
  const bytes = readFileSync(other);
  assert.throws(() => startResearchReplay({ ...f, runPath: other }));
  assert.throws(() => getResearchReplayStatus(other));
  assert.deepEqual(readFileSync(other), bytes);
  writeFileSync(f.csvPath, [header, measurements[0].replace('FALSE', 'perhaps')].join('\n'));
  assert.throws(() => startResearchReplay({ ...f, runPath: join(f.dir, 'invalid.sqlite'), budget: 1 }));
});

test('two policies consume the same seeded outcomes and enforce the same budget', t => {
  const f = fixture(t);
  const r1 = runRandomReplay({ ...f, budget: 4 });
  const r2 = runRandomReplay({ ...f, runPath: join(f.dir, 'random2.sqlite'), budget: 4 });
  const adaptive = runAdaptiveReplay({ ...f, runPath: join(f.dir, 'adaptive.sqlite'), budget: 4 });
  assert.equal(r1.status, 'complete');
  assert.equal(r1.metrics.observations, 4);
  assert.equal(r1.metrics.committed, 4);
  assert.equal(r1.history[0].candidate_id, adaptive.history[0].candidate_id);
  assert.equal(r1.history[0].probability, 0.5);
  const observations = s => s.history.map(r => [r.candidate_id, r.outcome]).sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(observations(r1), observations(adaptive));
  assert.deepEqual(r1.history.map(r => r.candidate_id), r2.history.map(r => r.candidate_id));
  assert.deepEqual(observations(r1), observations(r2));
  assert.deepEqual(runRandomReplay({ ...f, budget: 4 }), r1);
  assert.throws(() => runAdaptiveReplay({ ...f, budget: 4 }));
  assert.ok(r1.metrics.brier_score >= 0 && r1.metrics.brier_score <= 1);
  assert.equal(new Set(r1.history.map(r => r.candidate_id)).size, 4);
});

test('the CLI can resume a competing commitment and return a measured label with missing phase text', async t => {
  const f = fixture(t);
  writeFileSync(f.csvPath, [header,
    '1,1,0.1,2,0,0,private-batch,,FALSE',
    '2,1,0.1,2,1,1,other-batch,,TRUE',
  ].join('\n'));
  const { candidates } = startResearchReplay({ ...f, budget: 1 });
  const attempts = await Promise.all(candidates.map(c => run('src/replay.mjs', ['choose', '--run', f.runPath,
    '--round', '1', '--candidate', c.candidate_id, '--probability', '0.5', '--reason', '预先预测'])));
  assert.deepEqual(attempts.map(a => a.code).sort(), [0, 1]);
  assert.equal(getResearchReplayStatus(f.runPath).metrics.committed, 1);
  const selected = JSON.parse(attempts.find(a => a.code === 0).stdout);
  assert.equal(selected.outcome, null);
  const result = await run('src/replay.mjs', ['reveal', '--run', f.runPath, '--csv', f.csvPath, '--round', '1']);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).outcome.xrd, null);
  assert.equal(typeof JSON.parse(result.stdout).outcome.single_phase, 'boolean');
  assert.equal(getResearchReplayStatus(f.runPath).remaining_budget, 0);
  assert.throws(() => commitReplayChoice(f.runPath, { round: 2, candidateId: candidates[1].candidate_id,
    reason: '超过预算', probability: 0.5 }));
});

test('Pi freezes a choice, resumes without changing it and keeps operator paths off the model view', async t => {
  const f = fixture(t);
  const originalRun = process.env.SPINA_REPLAY_RUN, originalCsv = process.env.SPINA_REPLAY_CSV;
  t.after(() => {
    if (originalRun === undefined) delete process.env.SPINA_REPLAY_RUN; else process.env.SPINA_REPLAY_RUN = originalRun;
    if (originalCsv === undefined) delete process.env.SPINA_REPLAY_CSV; else process.env.SPINA_REPLAY_CSV = originalCsv;
  });
  const registry = new Map(), commands = new Map(), notifications = [];
  let active = ['another_tool'], trigger, pendingTurn;
  const hooks = new Map();
  registerReplayTools({
    registerTool: tool => registry.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    getActiveTools: () => [...active], setActiveTools: names => { active = [...names]; },
    on: (name, handler) => hooks.set(name, handler),
    // The actual Pi ExtensionAPI send call returns void. The run starts after the command returns.
    sendMessage: (message, options) => {
      assert.equal(options.triggerTurn,true);
      pendingTurn = async () => {
        const event = {messageType:'custom', message, systemPromptOptions:{selectedTools:active}};
        hooks.get('before_agent_start')(event);
        active = event.systemPromptOptions.selectedTools;
        try { await trigger(message.content); } finally { hooks.get('agent_settled')(); }
      };
    },
  });
  const ctx = { cwd: f.dir, isIdle: () => true, ui: { notify: message => notifications.push(message) } };
  const call = async (name, args) => (await registry.get(name).execute('test', args, undefined, undefined, ctx)).details;
  const command = async args => {
    pendingTurn = undefined;
    await commands.get('replay').handler(args,ctx);
    if (pendingTurn) await pendingTurn();
  };
  delete process.env.SPINA_REPLAY_RUN; delete process.env.SPINA_REPLAY_CSV;
  await command('');
  assert.match(notifications[0], /SPINA_REPLAY_RUN/);
  await assert.rejects(call('get_research_replay', {}), /SPINA_REPLAY_RUN/);
  startResearchReplay(f);
  process.env.SPINA_REPLAY_RUN = 'run.sqlite';
  const state = await call('get_research_replay', {});
  assert.equal(state.csv_configured, false);
  assert.equal(JSON.stringify(state).includes(f.dir), false);
  const candidate = state.candidates[0].candidate_id;
  await assert.rejects(call('step_research_replay', { round: 1 }));
  await assert.rejects(call('step_research_replay', { round: 1, candidate_id: candidate }));
  const selected = await call('step_research_replay', { round: 1, candidate_id: candidate, probability: 0.42, reason: '研究预测' });
  assert.equal(selected.status, 'awaiting_reveal');
  assert.equal(selected.record.outcome, null);
  assert.equal(getResearchReplayStatus(f.runPath).metrics.committed, 1);
  process.env.SPINA_REPLAY_CSV = 'DO_NOT_DISCLOSE/missing-source.csv';
  const blocked = await call('step_research_replay', { round: 1 });
  assert.equal(blocked.status, 'awaiting_reveal');
  assert.equal(JSON.stringify(blocked).includes('DO_NOT_DISCLOSE'), false);
  process.env.SPINA_REPLAY_CSV = 'private.csv';
  const revealed = await call('step_research_replay', { round: 1 });
  assert.equal(revealed.status, 'revealed');
  assert.equal(revealed.record.probability, 0.42);
  assert.deepEqual(await call('step_research_replay', { round: 1 }), revealed);
  assert.equal(getResearchReplayStatus(f.runPath).metrics.observations, 1);
  await assert.rejects(call('step_research_replay', { round: 1, candidate_id: candidate, probability: 0.99, reason: '改分数' }));
  trigger = async prompt => {
    assert.deepEqual(active, ['get_research_replay', 'step_research_replay']);
    assert.match(prompt, /逐轮/);
    const live = await call('get_research_replay', {});
    const second = await call('step_research_replay', { round: live.next_round, candidate_id: live.candidates[0].candidate_id,
      probability: 0.3, reason: '根据首轮结果更新' });
    assert.equal(second.status, 'revealed');
    assert.equal(second.record.round, 2);
  };
  await command('');
  assert.deepEqual(active, ['another_tool']);
  trigger = async () => {
    assert.deepEqual(active, ['get_research_replay']);
    throw new Error('provider interrupted');
  };
  await assert.rejects(command('status'), /provider interrupted/);
  assert.deepEqual(active, ['another_tool']);
  const random = { ...f, runPath: join(f.dir, 'random.sqlite'), budget: 1 };
  runRandomReplay(random);
  process.env.SPINA_REPLAY_RUN = random.runPath;
  await assert.rejects(call('get_research_replay', {}), /manual/);
  await assert.rejects(call('step_research_replay', { round: 1 }), /manual/);
});
