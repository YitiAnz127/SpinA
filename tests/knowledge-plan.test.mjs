import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord } from './helpers/research-fixtures.mjs';
import { loadKnowledgeCorpus } from '../src/knowledge-discovery.ts';
import { planKnowledgeQuestion, presentPlanEvidence, searchKnowledgePlan } from '../src/knowledge-plan.ts';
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
});
