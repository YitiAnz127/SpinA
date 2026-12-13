import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildLaunchOptions } from '../src/cli.mjs';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord,makeSample } from './helpers/research-fixtures.mjs';

test('the normal Pi launcher supplies local evidence before the first model stream and supports tracing that packet', async t => {
  const cwd=await mkdtemp(join(tmpdir(),'spina-knowledge-pi-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const store=await ExperimentStore.open(cwd);
  const record=makeRecord({paperId:'SPINA-0901',samples:[makeSample({id:'S1'})]});
  record.paper.title='Annealed ferrite sample';
  try {store.publish(record,store.getPaperState(record.paper.paper_id));} finally {store.close();}
  const requests=[];
  const server=createServer(async(req,res)=>{
    if(req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
    let body='';for await(const chunk of req)body+=chunk;
    const request=JSON.parse(body); requests.push(request);
    const message=request.messages.find(m=>m.role==='tool');
    const injected=request.messages.filter(m=>m.role==='user').map(m=>Array.isArray(m.content)?m.content.map(v=>v.text).join(''):m.content)
      .find(v=>v?.startsWith('SpinA 已针对当前问题检索本地研究记录'));
    const evidence=injected && JSON.parse(injected.slice(injected.indexOf('\n')+1));
    const hasPacket=Boolean(evidence?.hits?.length && evidence.packet_id);
    const delta=message ? {content:'Traced '+JSON.parse(message.content).traces.length+' evidence item'} :
      hasPacket ? {tool_calls:[{index:0,id:'test_call',type:'function',function:{name:'trace_knowledge_evidence',
        arguments:JSON.stringify({packet_id:evidence.packet_id,evidence_ids:[evidence.hits[0].evidence_id]})}}]} : {content:'Missing evidence on first request'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const [d,reason] of [[{role:'assistant'},null],[delta,null],[{},hasPacket&&!message?'tool_calls':'stop']])
      res.write('data: '+JSON.stringify({id:'reply',created:1,object:'chat.completion.chunk',model:request.model,choices:[{index:0,delta:d,finish_reason:reason}]})+'\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const agentDir=join(cwd,'agent');
  await mkdir(agentDir);
  await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{'fixture-local':{
    api:'openai-completions',apiKey:'fixture',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,
    models:[{id:'fixture-model',name:'Fixture',contextWindow:65536,maxTokens:1024,input:['text']}],
  }}}));
  const opts=buildLaunchOptions(['--offline','--no-session','--model','fixture-local/fixture-model','--thinking','off','-p','What annealing conditions do the ferrite preparations use?'],
    {...process.env,PI_CODING_AGENT_DIR:agentDir,PI_OFFLINE:'1',SPINA_KNOWLEDGE_PAGES:''});
  const child=spawn(opts.executable,opts.args,{cwd,env:opts.env,stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:50000});
  let stdout='',stderr='';
  child.stdout.on('data',v=>{stdout+=v;});child.stderr.on('data',v=>{stderr+=v;});
  const [code]=await once(child,'close');
  assert.equal(code,0,stderr.slice(-1200));
  assert.match(stdout,/Traced 1 evidence item/);
  assert.equal(requests.length,2);
  assert.equal(requests[1].messages.filter(m=>m.role==='tool').length,1);
});
