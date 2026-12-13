import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import guard, { createDesktopPi } from '../resources/src/desktop-pi.mjs';
import { SOL_POLICY } from '../src/model-policy.ts';
import { ResearchStore } from '../src/research/store.ts';
import { startResearchReplay } from '../src/research/replay.ts';

const start = { action: 'start', confirmed: true };
const prompt = message => ({ action: 'prompt', confirmed: true, message });
const status = { action: 'status' };
async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'spina-pi-desktop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function fixture(t) {
  const child = new EventEmitter(), requests = [];
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin.on('data', chunk => requests.push(JSON.parse(chunk.toString())));
  child.kill = () => { child.emit('close', 0); };
  child.stdin.once('end', child.kill);
  const pi = createDesktopPi({ projectRoot: process.cwd(), spawnImpl: (path, args, opts) => {
    assert.equal(path, process.execPath);
    assert.equal(opts.shell, false);
    for (const arg of ['--mode', 'rpc', '--no-builtin-tools', '--no-mcp', '--no-extensions', '--offline'])
      assert.ok(args.includes(arg));
    assert.equal(opts.env.SPINA_KNOWLEDGE_PAGES, undefined);
    opts.env.FIXTURE_API_KEY = 'sensitive-value-never-return';
    return child;
  } });
  t.after(() => pi.close());
  const emit = event => child.stdout.write(JSON.stringify(event) + '\n');
  function response(data) {
    const { id, type } = requests.at(-1);
    emit({ type: 'response', command: type, id, success: true, data });
  }
  async function ready() {
    assert.equal((await pi.run(start)).state, 'starting');
    emit({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'spina-desktop-working-only', statusText: 'ready' });
    response({ commands: ['spina', 'research', 'replay', 'distill'].map(name => ({ name, source: 'extension' })) });
    response({ model: { id: SOL_POLICY.model, provider: SOL_POLICY.provider } });
    assert.equal((await pi.run(status)).state, 'idle');
  }
  return { pi, ready, requests, child, emit, response };
}

test('Pi requires explicit consent and never accepts an RPC method or CLI options from the page', async t => {
  const { pi, ready, requests } = fixture(t);
  for (const input of [{ action: 'start' }, { ...start, confirmed: 'true' }, { ...start, args: ['--extension'] },
    { action: 'bash', command: 'test' }, { action: 'set_model' }, { action: '__proto__' }])
    await assert.rejects(pi.run(input));
  assert.equal(requests.length, 0);
  await ready();
  await assert.rejects(pi.run({ ...prompt('hello'), confirmed: false }));
  for (const value of [' !echo test', '\n!!cmd', '@file', '--extension', '/login', '/skill:abc',
    '/research !cmd', '/replay --config', '/spina extra', '/distill /foo', '/bash command', '/model', '/reload'])
    await assert.rejects(pi.run(prompt(value)));
  assert.deepEqual(requests.map(r => r.type), ['get_commands', 'get_state']);
  const message = '研究问题\n{"type":"bash","command":"example"}';
  await pi.run(prompt(message));
  assert.deepEqual(requests.at(-1), { id: '3', type: 'prompt', message });
  await assert.rejects(pi.run(prompt('another question')));
  assert.equal((await pi.run({ action: 'stop' })).state, 'stopping');
  assert.equal(requests.at(-1).type, 'abort');
});

test('Pi preserves nested research turns, unicode framing, safe event summaries and cancellation', async t => {
  const { pi, ready, emit, response, child } = fixture(t);
  await ready();
  await pi.run(prompt('/research 温度是否有影响？'));
  response({ disposition: 'handled' });
  assert.equal((await pi.run(status)).state, 'running');
  emit({ type: 'agent_start' });
  emit({ type: 'tool_execution_start', toolName: 'get_research_investigation', args: { secret: 'RAW_ARG' } });
  child.stderr.write('RAW_DIAGNOSTIC');
  emit({ type: 'message_end', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'PRIVATE_THOUGHT' },
    { type: 'text', text: '结果\u2028如下\u2029敏感值 sensitive-value-never-return\nBearer abcdefghijk' },
  ] } });
  emit({ type: 'agent_settled', aborted: false });
  const view = await pi.run(status);
  assert.equal(view.state, 'idle');
  assert.match(view.output, /get_research_investigation/);
  assert.match(view.output, /结果\u2028如下\u2029/);
  assert.doesNotMatch(view.output, /PRIVATE_THOUGHT|RAW_ARG|RAW_DIAGNOSTIC|sensitive-value|abcdefghijk/);
  await pi.run(prompt('/distill SPINA-0020'));
  response({ disposition: 'handled' });
  await pi.run({ action: 'stop' });
  emit({ type: 'agent_settled', aborted: true });
  assert.equal((await pi.run(status)).state, 'idle');
  await pi.run(prompt('/replay status'));
  emit({ type: 'extension_ui_request', method: 'notify', message: '尚未建立回放' });
  response({ disposition: 'handled' });
  assert.match((await pi.run(status)).output, /尚未建立回放/);
  await pi.run(prompt('问题'));
  emit({ type: 'extension_error', error: 'api_key=outside-secret' });
  assert.doesNotMatch((await pi.run(status)).error, /outside-secret/);
  assert.equal((await pi.run({ action: 'close' })).output, '');
});

test('Pi rejects sessions with missing guard and handles child termination', async t => {
  const { pi, response } = fixture(t);
  await pi.run(start);
  response({ commands: ['spina', 'research', 'replay', 'distill'].map(name => ({ name, source: 'extension' })) });
  assert.equal((await pi.run(status)).state, 'error');
  await assert.rejects(pi.run(prompt('问题')));
});

test('desktop Pi restricts the source for new and resumed studies and blocks unrelated tools', async t => {
  const cwd = await temporaryRoot(t);
  const database = await ResearchStore.open(cwd);
  try {
    for (const [id, source] of [['old', 'data/demo/spina.sqlite'], ['new', undefined]]) {
      database.createInvestigation({ id, revision: 1, updated_at: 'today', database: source });
    }
  } finally { database.close(); }
  const hooks = {};
  guard({ on: (key, fn) => { hooks[key] = fn; } });
  const invoke = (toolName, input) => hooks.tool_call({ toolName, input }, { cwd });
  for (const name of ['bash', 'powershell', 'read', 'edit', 'codemode']) assert.equal((await invoke(name, {})).block, true);
  assert.equal((await invoke('prepare_computation_spec', { structures: [{ path: '.env' }] })).block, true);
  assert.equal((await invoke('start_research_investigation', { database: 'demo' })).block, true);
  assert.equal((await invoke('resume_research_investigation', { id: 'old', database: 'working' })).block, true);
  const input = { id: 'new' };
  assert.equal(await invoke('resume_research_investigation', input), undefined);
  assert.equal(input.database, 'working');
});

test('Pi can bind a local manual replay only when the project CSV still matches', async t => {
  const root = await temporaryRoot(t);
  const csvPath = join(root, 'data/replay/K2CO3-all.csv');
  await mkdir(join(root, 'data/replay'), {recursive:true});
  await writeFile(csvPath, 'metal_initial_conc,metal_mmol,K2CO3_initial_conc,rate,precipitation_order,XRD,singlephase,FeCl3\n1,2,3,4,0,test,true,0\n');
  const runPath = join(root, '.runtime/replay/test.sqlite');
  startResearchReplay({runPath,csvPath,budget:1,seed:7});
  let launched = false;
  const pi = createDesktopPi({ projectRoot:root, spawnImpl: () => { launched = true; throw Error('unexpected launch'); } });
  assert.deepEqual(await pi.run({action:'replays'}), {runs:['test']});
  await assert.rejects(pi.run({...start, replay:'../test'}),/回放名称/);
  await writeFile(csvPath, 'changed');
  assert.deepEqual(await pi.run({action:'replays'}), {runs:[]});
  await assert.rejects(pi.run({...start,replay:'test'}),/校验不符/);
  assert.equal(launched,false);
});

test('installed Pi launches both extensions in offline RPC mode and handles /spina locally', { timeout: 55000 }, async t => {
  const cwd = await temporaryRoot(t);
  const pi = createDesktopPi({ projectRoot: cwd, spawnImpl: (path, args, opts) => {
    const env = Object.fromEntries(Object.entries(opts.env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|TEMP|TMP|COMSPEC|PATHEXT|WINDIR|LANG)$/i.test(key)));
    Object.assign(env, { PI_CODING_AGENT_DIR: join(cwd, 'agent'), HOME: cwd, USERPROFILE: cwd,
      LOCALAPPDATA: cwd, APPDATA: cwd, PI_OFFLINE: '1' });
    return spawn(path, args, { ...opts, env });
  } });
  t.after(() => pi.close());
  async function waitIdle() {
    let view;
    do {
      await pause(80);
      view = await pi.run(status);
    } while (['starting', 'running'].includes(view.state));
    assert.equal(view.state, 'idle', view.error);
    return view;
  }
  await pi.run(start);
  await waitIdle();
  await pi.run(prompt('/spina'));
  assert.match((await waitIdle()).output, /本地全文索引/);
  // Missing arguments and an unconfigured replay are handled entirely in the extension.
  for (const [message, expected] of [['/distill', /用法/], ['/research', /研究问题/], ['/replay status', /SPINA_REPLAY_RUN/]]) {
    await pi.run(prompt(message));
    assert.match((await waitIdle()).output, expected);
  }
  assert.equal((await pi.run({ action: 'close' })).state, 'closed');
});
