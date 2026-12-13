import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createDesktopConnections } from '../resources/src/desktop-connections.mjs';
import { createDesktopResearch } from '../resources/src/desktop-research.mjs';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';

const secret = 'mock-private-credential-12345';
const draft = {name:'实验室',provider:'custom',model:'lab/qa:1',baseUrl:'https://fixture.invalid/v1',apiKey:secret};
const ref = ({id,version,model}) => ({id,version,model});
const text = content => Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]});
const call = (name,args = {}) => Response.json({choices:[{finish_reason:'tool_calls',message:{
  role:'assistant',content:null,tool_calls:[{type:'function',id:'call1',function:{name,arguments:JSON.stringify(args)}}]}}]});
const assertPublic = value => assert.ok(!JSON.stringify(value).includes(secret),'credential exposed');
const ping = request => request.body.messages.at(-1).role === 'tool'
  ? text(JSON.parse(request.body.messages.at(-1).content).code) : call('spina_ping');

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(),'spina-model-connections-'));
  let stored;
  const vault = {read:async () => structuredClone(stored),write:async state => { stored = structuredClone(state); }};
  const requests = [];
  const fetchImpl = async (url,init) => {
    const request = {url,...init,body:init.body ? JSON.parse(init.body) : null};
    requests.push(request);
    if (init.method === 'GET') return Response.json({data:[{id:'lab/qa:1'},{id:secret},{id:'lab/general'}]});
    if (request.body.tools?.[0]?.function.name === 'spina_ping') return ping(request);
    return overrides.respond ? overrides.respond(request) : text('OK');
  };
  const args = {stateDir:root,vault,fetchImpl,login:overrides.login ?? (async () => { throw Error('Unexpected authorization'); })};
  const manager = createDesktopConnections(args);
  const research = await createDesktopResearch({projectRoot:root,resolveConnection:manager.resolveConnection,fetchImpl,
    readAttachment:overrides.readAttachment});
  t.after(async () => {
    research.close();
    await manager.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  const chat = (connection,message) => research.chat(message,{connectionRef:ref(connection)});
  return {root,args,manager,chat,research,requests,run:manager.run};
}

test('connection lifecycle binds tool capability to key, endpoint, model and saved revision',async t => {
  const {args,manager,requests,run} = await fixture(t);
  const start = await run({action:'list'});
  assert.equal(start.defaultId,'native');
  assert.deepEqual(start.connections,[]);
  assert.deepEqual(await run({...draft,action:'discover'}),{models:['lab/qa:1','lab/general']});
  assert.deepEqual(await run({...draft,action:'test'}),{tools:true});
  const saved = await run({...draft,action:'save',models:['lab/general'],makeDefault:true});
  assertPublic(saved);
  const first = saved.connections[0];
  assert.equal(saved.defaultId,first.id);
  assert.equal(first.tools,true);
  assert.equal(first.tested,true);
  assert.equal(first.hasKey,true);
  assert.equal('apiKey' in first,false);
  const old = await manager.resolveConnection(ref(first));
  assert.equal(old.apiKey,secret);
  assert.equal((await manager.resolveConnection({...ref(first),model:'lab/general'})).tools,false);
  await assert.rejects(manager.resolveConnection({...ref(first),model:'unconfigured'}));
  await assert.rejects(run({...draft,id:first.id,version:first.version,apiKey:'',action:'discover',baseUrl:'https://other.invalid'}));
  assert.equal(requests.length,3);
  const renamed = (await run({...draft,...ref(first),action:'save',name:'新名字',apiKey:''})).connections[0];
  assert.equal(old.signal.aborted,true);
  assert.equal(renamed.tools,true);
  assert.notEqual(renamed.version,first.version);
  await assert.rejects(manager.resolveConnection(ref(first)),/变化/);
  const replacement = await run({...draft,...ref(renamed),action:'save',apiKey:secret+'-rotated',tools:true,capabilities:{[draft.model]:true}});
  assertPublic(replacement);
  const after = replacement.connections[0];
  assert.equal(after.tools,false);
  assert.equal(after.tested,false);
  assert.equal((await run({action:'default',id:'native'})).defaultId,'native');
  assert.equal((await run({action:'default',...ref(after)})).defaultId,after.id);
  const reopened = createDesktopConnections(args);
  t.after(() => reopened.close());
  const reread = await reopened.run({action:'list'});
  assertPublic(reread);
  assert.equal(reread.defaultId,after.id);
  const live = await reopened.resolveConnection(ref(after));
  const removed = await reopened.run({action:'remove',...ref(after)});
  assert.equal(live.signal.aborted,true);
  assert.equal(removed.defaultId,'native');
  assert.deepEqual(removed.connections,[]);
  await assert.rejects(reopened.resolveConnection(ref(after)));
});

test('a failed save keeps the previous credentials, version and active session intact', async t => {
  const {args,manager,run} = await fixture(t);
  const saved = await run({...draft,action:'save',makeDefault:true});
  const c = saved.connections[0];
  const active = await manager.resolveConnection(ref(c));
  args.vault.write = async () => {throw Error('模拟磁盘故障');};
  await assert.rejects(run({...draft,...ref(c),action:'save',apiKey:'changed-key'}),/磁盘故障/);
  assert.deepEqual(await run({action:'list'}),saved);
  assert.equal(active.signal.aborted,false);
  assert.equal((await manager.resolveConnection(ref(c))).apiKey,secret);
});

test('service address validation and secret hygiene apply before any outbound call',async t => {
  const {run,requests} = await fixture(t);
  for (const bad of [
    {baseUrl:'http://remote.invalid/v1'},{baseUrl:'file:///tmp/a'},{baseUrl:'https://user:pass@host.invalid/v1'},
    {baseUrl:'https://fixture.invalid/v1?api_key=secret'},{baseUrl:'https://fixture.invalid/#x'},
    {provider:'deepseek',baseUrl:'https://api.deepseek.com.untrusted.invalid'},
    {provider:'qwen',baseUrl:'https://foo.cn-beijing.maas.aliyuncs.com.untrusted.invalid/compatible-mode/v1'},
    {provider:'unknown'}, {apiKey:''}, {apiKey:'key\nvalue'}, {name:secret}, {model:secret},
  ]) await assert.rejects(run({...draft,...bad,action:'test'}));
  assert.equal(requests.length,0);
  const local = (await run({...draft,baseUrl:'http://127.0.0.1:11434/v1/',apiKey:'',action:'save'})).connections[0];
  assert.equal(local.authMode,'local');
  assert.equal(local.hasKey,false);
  const workspace = 'https://workspace-001.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  await run({...draft,provider:'qwen',baseUrl:workspace,name:'千问',action:'discover'});
  assert.equal(requests[0].url,workspace+'/models');
});

test('untested connections handle text without a project DB and cannot read or silently upload attachments',async t => {
  const {chat,requests,run} = await fixture(t);
  const c = (await run({...draft,action:'save'})).connections[0];
  const answer = await chat(c,{question:'比较 NiCo2O4 制备条件',history:[
    {role:'assistant',content:'earlier answer',references:[{quote:'internal reference'}]}]});
  assert.equal(answer.text,'OK');
  assert.equal(answer.textOnly,true);
  assert.equal(answer.model,draft.model);
  assert.equal(answer.provider,'custom');
  assert.deepEqual(answer.hits,[]);
  assert.deepEqual(answer.trace,[]);
  assertPublic(answer);
  assertPublic(requests[0].body);
  assert.equal(requests[0].headers.Authorization,'Bearer '+secret);
  assert.equal(requests[0].body.tools,undefined);
  assert.doesNotMatch(JSON.stringify(requests[0].body),/internal reference|discover_knowledge_evidence/);
  await assert.rejects(chat(c,{question:'inspect',attachments:[{id:'a'.repeat(64),name:'test.pdf'}]}),/文本/);
  await assert.rejects(chat(c,{question:'inspect',paperIds:['NEW-0157']}),/文本/);
  assert.equal(requests.length,1);
});

test('verified tools reach the temporary work DB and read only explicitly selected PDF pages',async t => {
  const attachment = {id:'f'.repeat(64),name:'temporary.pdf'};
  let reads = 0;
  const {root,run,chat,requests} = await fixture(t,{
    respond:({body}) => {
      const last = body.messages.at(-1);
      if (last.role === 'tool') return text('Evidence received');
      if (body.tools?.length === 1) return call('search_attachment',{id:attachment.id,page:1});
      return call('find_papers',{q:'NEW-0157'});
    },
    readAttachment:async ({id,page}) => {
      reads++;
      assert.equal(id,attachment.id);
      assert.equal(page,1);
      return {total:1,matches:[{page:1,text:'Selected PDF excerpt'}]};
    },
  });
  const store = await ExperimentStore.open(root);
  const record = makeRecord({paperId:'NEW-0157',samples:[makeSample({id:'s1'})]});
  try {store.publish(record,store.getPaperState('NEW-0157'));} finally {store.close();}
  await run({...draft,action:'test'});
  const c = (await run({...draft,action:'save'})).connections[0];
  const a = await chat(c,{question:'NEW-0157'});
  assert.equal(a.failed,false,a.text);
  assert.equal(a.textOnly,false);
  assert.equal(a.hits[0].id,'NEW-0157');
  assert.equal(a.librarySource,'work');
  assert.equal(a.trace[0].tool,'find_papers');
  assert.equal(reads,0);
  const b = await chat(c,{question:'Read this PDF',attachments:[attachment]});
  assert.equal(b.failed,false,b.text);
  assert.equal(reads,1);
  assert.deepEqual(b.attachments[0].pages,[1]);
  assert.match(requests.at(-1).body.messages.at(-1).content,/Selected PDF excerpt/);
  assertPublic([a,b,requests.map(r=>r.body)]);
});

test('canceling during the initial vault read never opens the OAuth browser or commits a key',async t => {
  let launches = 0;
  const {run} = await fixture(t,{login:async () => { launches++; return secret; }});
  const oauth = run({action:'oauth',provider:'openrouter',name:'Router',model:'openrouter/auto'});
  await run({action:'cancelOAuth'});
  await assert.rejects(oauth,/取消/);
  assert.equal(launches,0);
  assert.deepEqual((await run({action:'list'})).connections,[]);
});

test('canceling OpenRouter authorization does not save a late credential',async t => {
  const started = Promise.withResolvers();
  const {run} = await fixture(t,{login:async ({signal}) => {
    started.resolve();
    await new Promise(done => signal.addEventListener('abort',done,{once:true}));
    return secret;
  }});
  const oauth = {action:'oauth',provider:'openrouter',name:'Router',model:'openrouter/auto'};
  const waiting = run(oauth);
  await started.promise;
  await assert.rejects(run(oauth),/授权/);
  await run({action:'cancelOAuth'});
  await assert.rejects(waiting);
  assert.deepEqual((await run({action:'list'})).connections,[]);
});

test('OAuth credentials do not cross the UI boundary or get replaced by a pasted key',async t => {
  const {run,requests} = await fixture(t,{login:async () => secret});
  const saved = await run({action:'oauth',provider:'openrouter',name:'Router',model:'openrouter/auto'});
  const first = saved.connections[0];
  assertPublic(saved);
  assert.equal(first.authMode,'oauth');
  await assert.rejects(run({...first,action:'save',apiKey:'replacement'}),/授权/);
  await run({...first,action:'discover'});
  assert.equal(requests[0].url,'https://openrouter.ai/api/v1/models/user');
  assert.equal(requests[0].headers.Authorization,'Bearer '+secret);
});

test('a stopped chat or disconnected account aborts the same provider request without fallback',async t => {
  const waits = [Promise.withResolvers(),Promise.withResolvers()];
  let i = 0;
  const {run,requests,research,chat} = await fixture(t,{respond:({signal}) => {
    waits[i++].resolve();
    return new Promise((_,reject) => signal.addEventListener('abort',() => reject(Error(secret)),{once:true}));
  }});
  const c = (await run({...draft,action:'save'})).connections[0];
  for (const n of [0,1]) {
    const requestId = 'cancel-'+n;
    const pending = chat(c,{requestId,question:'hello'});
    const rejected = assert.rejects(pending,err => !err.message.includes(secret));
    await waits[n].promise;
    if (!n) assert.equal(research.cancelChat(requestId),true);
    else await run({...ref(c),action:'remove'});
    await rejected;
    assert.equal(research.cancelChat(requestId),false);
  }
  assert.equal(requests.length,2);
});

// Copy just the actual entry point, so its relative root and .env are isolated.
// Forward imports to the real implementations, substituting only the vault and network.
test('native stdio routes resolve saved references server-side and reject stale or forged selections', {timeout:30000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'spina-isolated-worker-'));
  const dir = join(root,'resources/src');
  const original = new URL('../resources/src/',import.meta.url);
  await mkdir(dir,{recursive:true});
  await copyFile(new URL('desktop-worker.mjs',original),join(dir,'desktop-worker.mjs'));
  for (const name of ['desktop-tools','desktop-jobs','desktop-research'])
    await writeFile(join(dir,name+'.mjs'),'export * from '+JSON.stringify(new URL(name+'.mjs',original).href)+';');
  await writeFile(join(dir,'desktop-connections.mjs'),[
    'import {createDesktopConnections as create} from '+JSON.stringify(new URL('desktop-connections.mjs',original).href)+';',
    'const vault={read:async()=>null,write:async()=>{}};',
    'globalThis.fetch = async (url,init) => {',
    'if(url !== "https://fixture.invalid/v1/chat/completions" || init.headers.Authorization !== "Bearer '+secret+'") throw Error("wrong destination");',
    'return Response.json({choices:[{finish_reason:"stop",message:{content:"fixture result"}}]}); };',
    'export function createDesktopConnections(opts){return create({...opts,vault});}',
  ].join('\n'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(PATH|TMP|TEMP|SYSTEMROOT|WINDIR)$/i.test(name)));
  const proc = spawn(process.execPath,['--disable-warning=ExperimentalWarning',join(dir,'desktop-worker.mjs'),join(root,'state')],
    {cwd:dir,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const done = once(proc,'close');
  t.after(async () => {
    if (proc.exitCode == null) proc.kill();
    await done;
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  proc.stderr.resume();
  const output = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function query(path,params) {
    proc.stdin.write(JSON.stringify({id:++id,method:'query',args:{path,params}})+'\n');
    const next = await output.next();
    assert.equal(next.done,false);
    const result = JSON.parse(next.value);
    assertPublic(result);
    assert.equal(result.id,id);
    return result;
  }
  const saved = await query('/api/models',{...draft,action:'save'});
  const c = saved.value.connections[0];
  const message = {requestId:'req',question:'hello'};
  const answer = await query('/api/model-chat',{...ref(c),message,baseUrl:'https://other.invalid',apiKey:'forged'});
  assert.equal(answer.value.text,'fixture result');
  assert.equal((await query('/api/model-chat',{...ref(c),version:'stale',message})).ok,false);
  assert.equal((await query('/api/model-chat',{message})).ok,false);
  assert.equal((await query('/api/model-cancel',{requestId:'req'})).value,false);
  proc.stdin.end();
  assert.equal((await done)[0],0);
});
