import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';
import { loadKnowledgeCorpus } from '../src/knowledge-discovery.ts';
import { chooseDistinctStudyLeads, planKnowledgeQuestion, presentPlanEvidence, searchKnowledgePlan } from '../src/knowledge-plan.ts';
import { registerKnowledgeTools } from '../src/knowledge-tools.ts';

const query = '比较 cobalt nanowires 与 tin microrods，分别在哪种气氛和温度下处理？';
const plan = {query,targets:[
  {subject:'cobalt nanowires',evidence:'annealing temperature atmosphere'},
  {subject:'tin microrods',evidence:'annealing temperature atmosphere'},
]};

test('separate study discovery leads to two bound method pages under a shared evidence budget', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spina-plan-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const papers = [
    {id:'PLAN-A', title:'Cobalt nanowires for catalysis', method:'The nanowires were annealed at 600 °C for 3 h in argon.'},
    {id:'PLAN-B', title:'Tin microrods for oxide electrodes', method:'The microrods were annealed at 350 °C for 2 h in air.'},
  ];
  const store = await ExperimentStore.open(root);
  try {
    for (const p of papers) {
      const record = makeRecord({paperId:p.id});
      record.paper.title = p.title;
      record.paper.doi = '10.1000/'+p.id;
      store.publish(record, store.getPaperState(p.id));
    }
  } finally {store.close();}
  const db = join(root,'data/distillation/spina.sqlite'), path = join(root, 'pages.jsonl');
  const sha = createHash('sha256').update(await readFile(db)).digest('hex');
  const pages = papers.flatMap(p => ['Introduction. Motivation for the devices.',p.method].map((text,i) => ({
    paper_id:p.id,source_id:'src_1',page:2+i,source_kind:'body',path:'data/paper/fixture.pdf',
    sha256:'a'.repeat(64),title:p.title,doi:'10.1000/'+p.id,text,
  })));
  await writeFile(path,[{format:'spina-knowledge-pages-v1',database_sha256:sha},...pages].map(x=>JSON.stringify(x)).join('\n'));
  const corpus = await loadKnowledgeCorpus(db,{pagesPath:path});
  const result = searchKnowledgePlan(corpus,plan,{limit:2});
  assert.deepEqual(result.hits.map(h=>[h.target_index,h.paper_id,h.page]),[[0,'PLAN-A',3],[1,'PLAN-B',3]]);
  const visible = presentPlanEvidence(result.hits,1600);
  assert.equal(visible.length,2);
  assert.equal(visible[1].sample_id,null);
  assert.equal(visible[0].quote,papers[0].method);
  assert.equal(visible[1].quote,papers[1].method);
  for (const strategy of ['flat','scoped']) {
    assert.equal(searchKnowledgePlan(corpus,plan,{strategy,limit:2,source_kind:'si'}).hits.length,0);
    assert.throws(()=>searchKnowledgePlan(corpus,plan,{strategy,limit:1}),/limit/);
  }
  const tools = new Map();
  registerKnowledgeTools({registerTool: tool=>tools.set(tool.name,tool)},db,path);
  const run = await tools.get('discover_knowledge_evidence').execute('r',{...plan,limit:2},undefined,undefined,{cwd:root});
  assert.deepEqual(run.details.hits,visible);
  assert.deepEqual(run.details.target_coverage.map(target=>target.candidate_evidence_ids),[['E1'],['E2']]);
});

test('a flexible target leaves the shared DOI for the target with no relevant alternative',()=>{
  const study=(paper_id,doi,score)=>({paper_id,doi,score});
  const lists=[
    [study('A','10.1000/shared',10),study('B','10.1000/alternative',9)],
    [study('ALIAS-A','https://doi.org/10.1000/shared',10),study('C','10.1000/weak',6)],
  ];
  assert.deepEqual(chooseDistinctStudyLeads(lists),[1,0]);
  assert.deepEqual(chooseDistinctStudyLeads([lists[0].slice(0,1),lists[1]]),[0,0]);
  assert.deepEqual(chooseDistinctStudyLeads([[],lists[1]]),[0,0]);
});

test('a clipped PDF quote is a contiguous span focused on the requested endpoint', () => {
  const text = 'Ordinary introduction and more context. '.repeat(32) + ' The measured overpotential was 185 mV at a current density of 10 mA cm−2.';
  const hit = {target_index:0,target_indices:[0],target:'anode',evidence_need:'overpotential current density',
    paper_id:'PLAN-A',title:'Example study',sample_id:'',source_id:'src_2',source_kind:'si',page:5,
    page_text_offset:40,part:'pdf_passage',version:'verified',quotes:[text],fields:[]};
  const rows = presentPlanEvidence([hit],640), row = rows[0];
  assert.ok(JSON.stringify(rows).length<=640);
  assert.equal(row.excerpted,true);
  assert.ok(row.quote_offset>0);
  assert.equal(row.page_text_offset,40+row.quote_offset);
  assert.equal(row.quote,text.slice(row.quote_offset,row.quote_offset+row.quote.length));
  assert.match(row.quote,/185 mV/);
});

test('explicitly parallel clauses are split and ambiguous questions remain one target', () => {
  assert.deepEqual(planKnowledgeQuestion(query).targets.map(t=>t.subject),['cobalt nanowires','tin microrods']);
  assert.equal(planKnowledgeQuestion('镍和铁组成的氧化物怎样制备？').targets.length,1);
  const words = planKnowledgeQuestion('我想比较两种路线。找一种电纺铁氧体，再找一种共沉淀粉体，分别报告退火温度。');
  assert.deepEqual(words.targets.map(t=>t.subject),['电纺铁氧体','共沉淀粉体']);
  assert.ok(words.targets.every(t=>t.evidence.includes('退火温度')));
  const requested = '同一种配方能兼顾析氢与析氧吗？先找同一蛋白凝胶工艺下铜、镍、钴铁氧体的析氧排序，再找镁替代镍铁氧体中的最佳组成。';
  const plan = planKnowledgeQuestion(requested);
  assert.deepEqual(plan.targets,[
    {subject:'同一蛋白凝胶工艺下铜、镍、钴铁氧体的析氧排序',evidence:'同一蛋白凝胶工艺下铜、镍、钴铁氧体的析氧排序'},
    {subject:'镁替代镍铁氧体中的最佳组成',evidence:'镁替代镍铁氧体中的最佳组成'},
  ]);
  assert.deepEqual(planKnowledgeQuestion('First find cobalt ferrite, then find nickel ferrite. Report the calcination temperature.')
    .targets.map(t=>t.subject),['cobalt ferrite','nickel ferrite']);
  const broad = '我在筛选材料。哪一种覆盖层能提高光电流？';
  assert.equal(planKnowledgeQuestion(broad).targets[0].subject,broad);
});

test('a containing source sentence preserves conditions supported by its nested quotations', () => {
  const a = 'heated at 550 °C for 3 h';
  const b = 'under flowing argon';
  const full = `The electrode was ${a} ${b}.`;
  const conditions = [['temperature','550 °C',1],['duration','3 h',1],['atmosphere','argon',2]];
  const hit = {target_index:0,target_indices:[0],target:'electrode',evidence_need:'temperature duration atmosphere',
    paper_id:'A',title:'Example',sample_id:'a',sample:'A',source_id:'src_1',source_kind:'body',page:3,
    part:'steps.heat',version:'verified',quotes:[full,a,b],fields:conditions.map(([name,value,quote_index])=>({
      field_path:'samples.a.steps.heat.conditions.'+name, raw:value,value,quote_index,status:'reported',note:'',unit:null,
    }))};
  const [result]=presentPlanEvidence([hit],1600);
  assert.equal(result.quote,full);
  assert.deepEqual(result.fields.map(f=>f.value),['550 °C','3 h','argon']);
});

test('a shortened plan retains rare original-question clues and distinct same-page sample operations', async t => {
  const root = await mkdtemp(join(tmpdir(),'spina-original-question-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const store = await ExperimentStore.open(root);
  try {
    // Similar studies outnumber the 16 seed passages; only the original question
    // retains the processing route that identifies the requested study.
    for (let i=0;i<18;i++) {
      const id='DECOY-'+String(i).padStart(2,'0');
      const record=makeRecord({paperId:id,samples:[makeSample({id:'powder',name:'ZnFe2O4',formula:'ZnFe2O4'})]});
      record.paper.title = 'Zinc ferrite powders'; record.paper.doi='10.1000/'+id;
      store.publish(record,store.getPaperState(id));
    }
    const sample=makeSample({id:'zinc.0.2',name:'ZnFe2O4',formula:'ZnFe2O4'});
    const template=sample.steps[0];
    sample.steps=['dry','fire','activate'].map((op,i)=>{
      const step=structuredClone(template), raw=(300+i*100)+' °C';
      const note=`Freeze-cast zinc ferrite was processed at ${raw} for ${i+2} h (${op}).`;
      step.local_id='stage.'+(i+1);
      step.operation.raw=step.operation.value=op;
      step.conditions[0].fact.raw=step.conditions[0].fact.value=raw;
      step.conditions[1].fact.raw=step.conditions[1].fact.value=(i+2)+' h';
      for(const f of [step.operation,...step.conditions.map(c=>c.fact)]) f.evidence=[{source_id:'src_1',page:2,quote:note}];
      return step;
    });
    const record=makeRecord({paperId:'TARGET-Z',samples:[sample]});
    record.paper.title='Directional freeze casting for zinc ferrite dielectric resonators'; record.paper.doi='10.1000/target';
    store.publish(record,store.getPaperState('TARGET-Z'));
  } finally {store.close();}
  const corpus=await loadKnowledgeCorpus(join(root,'data/distillation/spina.sqlite'),{pagesPath:''});
  const result=searchKnowledgePlan(corpus,{
    query:'What temperatures and durations are reported for directional freeze casting of zinc ferrite dielectric resonators?',
    targets:[{subject:'zinc ferrite',evidence:'temperature duration'}],
  },{limit:8});
  const targetRows=result.hits.filter(h=>h.paper_id==='TARGET-Z' && h.sample_id==='zinc.0.2' && h.page===2);
  assert.equal(result.hits[0].paper_id,'TARGET-Z');
  assert.deepEqual([...new Set(targetRows.map(h=>h.part))].sort(),['steps.stage.1','steps.stage.2','steps.stage.3']);
  const comparison = searchKnowledgePlan(corpus,{
    query:'找两篇独立研究分别报告 zinc ferrite 退火温度。',
    targets:[{subject:'zinc ferrite powders',evidence:'annealing temperature'},{subject:'zinc ferrite powders',evidence:'annealing temperature'}],
  },{limit:2});
  assert.equal(comparison.candidate_studies,2);
  const oneTarget = searchKnowledgePlan(corpus,{
    query:'找两篇独立研究分别报告 zinc ferrite 退火温度。',
    targets:[{subject:'zinc ferrite powders',evidence:'annealing temperature'}],
  },{limit:2});
  assert.equal(oneTarget.separate_studies_requested,true);
  assert.equal(oneTarget.candidate_studies,2);
});
