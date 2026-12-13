import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExperimentStore } from '../src/distillation/store.ts';
import { registerKnowledgeTools } from '../src/knowledge-tools.ts';
import { fact, makeRecord, makeSample } from './helpers/research-fixtures.mjs';

const anneal = 'Ferrite precursor was annealed under helium at 520 °C.';
const dwell = 'The hold time in the helium furnace was 90 min.';
const extra = 'The zeolite support was discussed alongside several related specimens.';
const original = Buffer.from('%PDF-fixture original attachment bytes');
const originalSha = createHash('sha256').update(original).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'spina-trace-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const store = await ExperimentStore.open(root);
  const records = ['A','B'].map(id=>{
    const parent = makeSample({id:'shared'}), child = makeSample({id:'child',sharedFrom:'shared'});
    const other = makeSample({id:'other'});
    child.steps = []; other.steps = [];
    const record = makeRecord({paperId:'DOC-'+id, samples:[parent,child,other]});
    record.paper.doi = '10.1234/'+id;
    record.sources[0].path='data/paper/'+id+'.pdf';
    record.sources.push({...record.sources[0],id:'src_2',kind:'si',path:'data/paper/'+id+'-SI.pdf'});
    const step = parent.steps[0];
    step.operation = fact('annealing', 'annealing', null,'reported',{evidence:[{source_id:'src_1',page:2,quote:anneal}]});
    step.conditions = [{name:'temperature',fact:fact('520 °C',520,'°C','reported',{evidence:[{source_id:'src_1',page:2,quote:anneal}]})},
      {name:'duration',fact:fact('90 min',90,'min','reported',{evidence:[{source_id:'src_2',page:1,quote:dwell}]})}];
    return record;
  });
  try { for (const r of records) store.publish(r, store.getPaperState(r.paper.paper_id)); }
  finally {store.close();}
  const db=join(root,'data/distillation/spina.sqlite'), file=join(root,'pages.jsonl');
  const sha=createHash('sha256').update(await readFile(db)).digest('hex');
  const rows=records.flatMap(r=>[
    {paper_id:r.paper.paper_id,source_id:'src_1',source_kind:'body',page:2,text:anneal,path:r.sources[0].path},
    {paper_id:r.paper.paper_id,source_id:'src_1',source_kind:'body',page:5,text:extra,path:r.sources[0].path},
    {paper_id:r.paper.paper_id,source_id:'src_2',source_kind:'si',page:1,text:dwell,path:r.sources[1].path},
  ].map(row=>({...row,doi:r.paper.doi,title:r.paper.title,sha256:originalSha})));
  await writeFile(file,[{format:'spina-knowledge-pages-v1',database_sha256:sha},...rows].map(row=>JSON.stringify(row)).join('\n'));
  const tools=new Map();
  registerKnowledgeTools({registerTool: tool=>tools.set(tool.name,tool)}, db, file);
  const ctx = {cwd:root,sessionManager:{getSessionId:()=>'fixture'}};
  const call = async (name, input, context=ctx) => (await tools.get(name).execute('call',input,undefined,undefined,context)).details;
  return {call,records,root,ctx};
}

test('a cross-paper discovery can trace one selected process per source, including conditions on separate SI pages', async t => {
  const {call}=await fixture(t);
  const result=await call('discover_knowledge_evidence',{query:'helium annealing temperature',limit:12});
  const steps=new Map(result.hits.filter(h => h.part==='steps.ST1').map(h=>[h.paper_id,h.evidence_id]));
  assert.equal(steps.size,2);
  const trace=await call('trace_knowledge_evidence',{packet_id:result.packet_id,evidence_ids:[...steps.values()]});
  for (const item of trace.traces) {
    assert.equal(item.record_ref.revision,1);
    assert.equal(item.binding,'sample_record');
    assert.equal(item.owner_sample_id,'shared');
    assert.equal(item.step.operation,'annealing');
    const condition=item.fields.find(f=>f.field_path.endsWith('.conditions.duration'));
    const citation=item.citations.find(x=>condition.citation_ids.includes(x.id));
    assert.equal(condition.value,90);
    assert.equal(citation.source_kind,'si');
    assert.equal(citation.source_path,'data/paper/'+item.paper.paper_id.slice(-1)+'-SI.pdf');
    assert.equal(citation.physical_page,1);
    assert.equal(citation.page_check.status,'quote_located');
    assert.equal(citation.original_check,'original_missing');
    assert.equal(citation.quote,dwell);
  }
  const params={packet_id:result.packet_id,evidence_ids:[steps.get('DOC-A')]};
  const inherited=(await call('trace_knowledge_evidence',{...params,for_sample:'child'})).traces[0];
  assert.equal(inherited.binding,'shared_ancestor_record');
  assert.equal(inherited.selected_sample_id,'child');
  assert.deepEqual(inherited.sample_chain.map(s=>s.id),['shared','child']);
  await assert.rejects(call('trace_knowledge_evidence',{...params,for_sample:'other'}),/不在目标样品/);
});

test('tracing a cached quote distinguishes a matching original, a replaced SI and a missing PDF',async t=>{
  const {call,root}=await fixture(t);
  const result=await call('discover_knowledge_evidence',{query:'helium annealing temperature',limit:12});
  const hit=result.hits.find(h=>h.paper_id==='DOC-A' && h.part==='steps.ST1' && h.source_id==='src_1');
  const params={packet_id:result.packet_id,evidence_ids:[hit.evidence_id]};
  await mkdir(join(root,'data/paper'),{recursive:true});
  const body=join(root,'data/paper/A.pdf'), supplement=join(root,'data/paper/A-SI.pdf');
  await writeFile(body,original);
  await writeFile(supplement,original);
  const [matched]=(await call('trace_knowledge_evidence',params)).traces;
  assert.equal(matched.source.original_check,'original_matched');
  assert.equal(matched.citations.find(c=>c.source_id==='src_2').original_check,'original_matched');
  await writeFile(supplement,'%PDF-fixture bytes changed');
  await rm(body);
  const [stale]=(await call('trace_knowledge_evidence',params)).traces;
  assert.equal(stale.source.original_check,'original_missing');
  const citation=stale.citations.find(c=>c.source_id==='src_2');
  assert.equal(citation.original_check,'original_changed');
  assert.equal(citation.page_check.status,'quote_located');
});

test('raw page text keeps its source and stays unbound; a stale revision or cross-session handle is refused', async t => {
  const {call,ctx,records,root}=await fixture(t);
  const result=await call('discover_knowledge_evidence',{query:'zeolite support',paper_id:'DOC-A',limit:3});
  const hit=result.hits.find(h=>h.part==='pdf_passage');
  const params={packet_id:result.packet_id,evidence_ids:[hit.evidence_id]};
  const trace=(await call('trace_knowledge_evidence', params)).traces[0];
  assert.equal(trace.sample_id,null);
  assert.equal(trace.binding,'page_passage');
  assert.equal(trace.page_window.text,extra);
  assert.equal(trace.matching_stored_fields.length,0);
  await assert.rejects(call('trace_knowledge_evidence',params,{...ctx,sessionManager:{getSessionId:()=>'second'}}),/其他会话/);
  await assert.rejects(call('trace_knowledge_evidence',{...params,evidence_ids:['E200']}),/没有返回/);
  const store=await ExperimentStore.open(root);
  try {
    const next={...records[0],revision:2,verified_at:'2026-11-02T00:00:00.000Z'};
    store.publish(next,store.getPaperState(next.paper.paper_id));
  } finally {store.close();}
  await assert.rejects(call('trace_knowledge_evidence',params),/已更新/);
});

test('a step whose ID is a prefix of another step keeps only its own conditions', async t => {
  const root = await mkdtemp(join(tmpdir(),'spina-trace-decimal-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const sample = makeSample({id:'Li0.07'});
  const step = sample.steps[0];
  step.local_id = 'S1';
  const sibling = structuredClone(step);
  sibling.local_id = 'S1.5';
  sibling.operation = fact('drying','drying');
  sample.steps.push(sibling);
  const record=makeRecord({paperId:'TRACE-DECIMAL',samples:[sample]});
  const store=await ExperimentStore.open(root);
  try {store.publish(record,store.getPaperState(record.paper.paper_id));} finally {store.close();}
  const tools=new Map();
  registerKnowledgeTools({registerTool:t=>tools.set(t.name,t)},join(root,'data/distillation/spina.sqlite'));
  const ctx={cwd:root};
  const result=(await tools.get('discover_knowledge_evidence').execute('s',{query:'annealing',limit:12},undefined,undefined,ctx)).details;
  const match=result.hits.find(h=>h.part === 'steps.S1');
  assert.ok(match);
  const trace=(await tools.get('trace_knowledge_evidence').execute('t',{packet_id:result.packet_id,evidence_ids:[match.evidence_id]},undefined,undefined,ctx)).details.traces[0];
  assert.equal(trace.owner_sample_id,'Li0.07');
  assert.ok(trace.fields.length);
  assert.ok(trace.fields.every(f=>!f.field_path.includes('steps.S1.5.')));
  assert.ok(trace.citations.every(c=>c.page_check.status === 'stored_only'));
});
