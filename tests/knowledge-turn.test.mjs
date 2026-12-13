import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import spina from '../src/spina.ts';
import { knowledgeTurnQuery, registerKnowledgeTurns } from '../src/knowledge-turn.ts';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord } from './helpers/research-fixtures.mjs';

test('routes free-form Chinese and English research prompts, leaving named papers, commands and arithmetic to their own tools', () => {
  for (const q of ['怎样比较两种尖晶石的煅烧条件？', 'Which ferrites use an inert atmosphere?', 'LiCoO₂ 退火温度有多高？'])
    assert.equal(knowledgeTurnQuery(q).query,q);
  for (const q of ['NaCl 的摩尔质量是多少？','解释一下牛顿第二定律。','/distill SPINA-0001','蒸馏这篇尖晶石论文',
    '请查 SPINA-0020 的煅烧温度','What is the OER of NEW-0024?', '不要查库，解释尖晶石结构','再讲个笑话',
    '用户已启动 SpinA 自主科研模式。比较镍和铁的析氧。'])
    assert.equal(knowledgeTurnQuery(q,'前一题讨论了尖晶石的煅烧'),undefined,q);
  const previous = '有哪些铁氧体水热路线？';
  assert.equal(knowledgeTurnQuery('那如果换成惰性气氛呢？',previous).query,previous+'\n追问：那如果换成惰性气氛呢？');
  assert.equal(knowledgeTurnQuery('那原文在哪一页？',previous),undefined);
  assert.equal(knowledgeTurnQuery('那刚才报告的煅烧温度在哪一页？',previous),undefined);
  const long='尖晶石制备：'+'工艺说明。'.repeat(550)+'请给出两条路线';
  assert.equal(knowledgeTurnQuery(long).query.length,2000);
  assert.ok(knowledgeTurnQuery(long).query.endsWith('请给出两条路线'));
});

test('automatic user-turn lookup does not run for auxiliary requests, disabled discovery or page-only follow-ups', async () => {
  let handler, active=true, calls=0;
  registerKnowledgeTurns({on:(_,fn)=>{handler=fn;},getActiveTools:()=>active ? ['discover_knowledge_evidence'] : []},
    async p=>{calls++; return {content:[{type:'text',text:JSON.stringify({query:p.query})}]};});
  const history=[];
  const ctx={sessionManager:{getBranch:()=>history}};
  assert.equal(await handler({messageType:'custom',message:{content:'尖晶石'}},ctx),undefined);
  active=false;
  assert.equal(await handler({messageType:'user',prompt:'尖晶石有什么制备路线'},ctx),undefined);
  assert.equal(calls,0);
  active=true;
  const first=await handler({messageType:'user',prompt:'尖晶石有什么制备路线'},ctx);
  history.push({type:'message',message:{role:'user'}},{...first.message,type:'custom_message'});
  assert.equal(await handler({messageType:'user',prompt:'那是哪一页？给出出处。'},ctx),undefined);
  const next=await handler({messageType:'user',prompt:'那如果换成惰性气氛呢？'},ctx);
  assert.match(next.message.content,/尖晶石有什么制备路线/);
  assert.match(next.message.content,/惰性气氛/);
  assert.equal(calls,2);
});

test('the default SpinA extension uses a matching work snapshot and falls back with a warning when it becomes stale', async t => {
  const root=await mkdtemp(join(tmpdir(),'spina-work-turn-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=await ExperimentStore.open(root);
  const record=makeRecord({paperId:'T-1'});
  record.paper.title='Neutron diffraction of ferrites';
  try { store.publish(record,store.getPaperState('T-1')); } finally {store.close();}
  const db=join(root,'data/distillation/spina.sqlite');
  const digest=createHash('sha256').update(await readFile(db)).digest('hex');
  const folder=join(root,'data/literature');
  await mkdir(folder,{recursive:true});
  const file=join(folder,'working-knowledge-pages.jsonl');
  const page={paper_id:'T-1',source_id:'src_1',source_kind:'body',path:record.sources[0].path,sha256:'a'.repeat(64),
    page:2,title:record.paper.title,doi:record.paper.doi,text:'Polarized neutron diffraction established ferrimagnetic coupling in the ferrite.'};
  await writeFile(file,[{format:'spina-knowledge-pages-v1',database_sha256:digest},page].map(x=>JSON.stringify(x)).join('\n'));
  const old=process.env.SPINA_KNOWLEDGE_PAGES;
  delete process.env.SPINA_KNOWLEDGE_PAGES;
  t.after(()=>{if(old!==undefined)process.env.SPINA_KNOWLEDGE_PAGES=old;else delete process.env.SPINA_KNOWLEDGE_PAGES;});
  const tools=new Map(), callbacks=[];
  spina({registerMarkdownTransformer(){},registerCommand(){},registerTool(tool){tools.set(tool.name,tool);},
    getActiveTools:()=>[...tools.keys()],on:(event,fn)=>{if(event==='before_agent_start')callbacks.push(fn);}});
  const ctx={cwd:root,sessionManager:{getBranch:()=>[],getSessionId:()=> 'case'}};
  async function query() {
    const ev={messageType:'user',prompt:'What does neutron diffraction reveal about these ferrites?'};
    for(const cb of callbacks) {
      const result=await cb(ev,ctx);
      if (result?.message) return JSON.parse(result.message.content.split('\n').slice(1).join('\n'));
    }
    assert.fail('No first-turn evidence was supplied');
  }
  const found=await query();
  const hit=found.hits.find(h=>h.paper_id==='T-1' && h.page===2 && h.part==='pdf_passage');
  assert.ok(hit,'Expected a result from the work-specific page snapshot');
  const trace=await tools.get('trace_knowledge_evidence').execute('trace',{packet_id:found.packet_id,evidence_ids:[hit.evidence_id]},
    undefined,undefined,ctx);
  assert.equal(trace.details.traces.length,1);
  await writeFile(file,[{format:'spina-knowledge-pages-v1',database_sha256:'b'.repeat(64)},page].map(x=>JSON.stringify(x)).join('\n'));
  const fallback=await query();
  assert.ok(fallback.warnings.some(w=>/快照/.test(w)));
  assert.ok(fallback.hits.every(h=>h.part !== 'pdf_passage'));

  process.env.SPINA_KNOWLEDGE_PAGES=file;
  const explicit=[];
  spina({registerMarkdownTransformer(){},registerCommand(){},registerTool(){},
    getActiveTools:()=>['discover_knowledge_evidence'],on:(event,fn)=>{if(event==='before_agent_start')explicit.push(fn);}});
  const reports=await Promise.all(explicit.map(cb=>cb({messageType:'user',prompt:'What do the ferrite studies report?'},ctx)));
  const failure=reports.find(r=>r?.message)?.message;
  assert.equal(failure?.display,true);
  assert.match(failure.content,/首轮知识检索未完成.*不匹配/);
});
