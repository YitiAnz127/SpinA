import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResearchStore } from '../src/research/store.ts';
import { assessPaperEvidence, newInvestigation, planMeasurement, recordMeasurement } from '../src/research/investigation.ts';
import { extendInvestigation, runInvestigation, startInvestigation } from '../src/research/investigation-runner.ts';
import { analyzeInvestigationDocuments } from '../src/research/investigation-evidence.ts';
import { synthesizeInvestigation } from '../src/research/study-synthesis.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';
import { runJson } from './helpers/cli.mjs';

function fixture(t, count = 2) {
  const store = ResearchStore.inMemory();
  t.after(() => store.close());
  const records = Array.from({length: count}, (_, index) => {
    const record = makeRecord({ paperId: 'P' + (index + 1), samples: [makeSample({id:'A'}), makeSample({id:'B', temperature:'950 °C'})] });
    record.paper.doi += '-' + index;
    return { record, version:'verified' };
  });
  const knowledge = {
    getPaper: id => records.find(item => item.record.paper.paper_id === id)?.record ?? null,
    readPublishedVersions: () => ({records, warnings: []}),
  };
  return {store, knowledge, records};
}
const query = { question: '比较同条件下的指标', metric: 'η10', paper_id: 'P1', formula: 'NiFe2O4', budget: 2 };
const prediction = { control:'A', treatment:'B', direction:'increase', tolerance:1, unit:'mV' };
const missing = input => ({ paper_id: input.paper_id, record_ref: input.record_ref, metric: input.metric, sample_ids: input.samples,
  sources: [], observations: [], contrasts: [], counterevidence: [], gaps: ['条件未齐'], next_actions: ['需要同协议测量'] });
const pair = { control:'B', treatment:'A', unit:'mV', delta:-5, comparable:true, confounded:false, assessment:{status:'single_variable_contrast', explanation:'已核对变量'} };

test('a frozen step survives interruption, selects a second source on missing evidence and stops at its budget', async t => {
  const {store, knowledge} = fixture(t, 3);
  const started = startInvestigation(store, knowledge, {...query, prediction});
  const broken = async () => { throw new Error('模拟解析器中断'); };
  await assert.rejects(runInvestigation(store, knowledge, '.', started.id, { collect:broken }), /模拟解析器中断/);
  const reserved = store.getInvestigation(started.id);
  assert.equal(reserved.steps.length, 1);
  assert.equal(reserved.steps[0].result, undefined);
  const collect = async (_root, _knowledge, input) => {
    const inDb = store.getInvestigation(started.id).steps.at(-1);
    assert.equal(inDb.target.ref.paper_id, input.paper_id);
    assert.equal(inDb.result, undefined);
    assert.ok(inDb.expected);
    return missing(input);
  };
  const finished = await runInvestigation(store, knowledge, '.', started.id, { collect });
  assert.deepEqual(finished.steps.map(step => step.target.ref.paper_id), ['P1','P2']);
  assert.equal(finished.steps[0].id, reserved.steps[0].id);
  assert.equal(finished.steps[1].prediction, null);
  assert.equal(finished.status, 'budget_reached');
  assert.equal((await runInvestigation(store, knowledge, '.', started.id, { collect })).revision, finished.revision);
  extendInvestigation(store, knowledge, started.id, {budget:3});
  assert.equal((await runInvestigation(store, knowledge, '.', started.id, {collect})).steps.length, 3);
});

test('a multi-study goal survives resume and stops only after matched source protocols even when the directions differ', async t => {
  const {store, knowledge, records} = fixture(t, 3);
  for (const {record} of records) {
    record.draft.samples = ['A','B'].map((id, index) => makeSample({
      id, temperature: index ? '950 °C' : '900 °C', extraCondition: { name: 'atmosphere', value: 'air' },
    }));
  }
  const header = ['Sample','OER η10 at 10 mA cm−2 [mV]','Method','Electrolyte','Normalization basis',
    'Reference scale','iR correction','Loading (mg/cm2)','Scan rate (mV/s)'];
  const collect = async (_root, k, input) => {
    const paper = k.getPaper(input.paper_id);
    const delta = input.paper_id === 'P1' ? 10 : -12;
    const rows = ['A','B'].map((id,i) => [id, String(500 + i * delta), 'LSV','1 M KOH','geometric area','RHE','85%','0.2','5']);
    const doc = {id:'body',kind:'body',path:paper.sources[0].path,sha256:input.paper_id.slice(-1).repeat(64),
      pages:[{number:1,text:'Table 1. OER activity measured by LSV in 1 M KOH.',extraction_method:'pdfplumber',tables:[{rows:[header,...rows]}]}]};
    return analyzeInvestigationDocuments(paper,'verified',[doc],input);
  };
  const start = startInvestigation(store,knowledge,{...query,formula:undefined,factor:'temperature',min_studies:2});
  assert.equal(start.formula,'NiFe2O4');
  const partly = await runInvestigation(store,knowledge,'.',start.id,{steps:1,collect});
  assert.equal(partly.status,'ready');
  assert.equal(synthesizeInvestigation(partly).counts.controlled_studies,1);
  const done = await runInvestigation(store,knowledge,'.',start.id,{collect});
  const summary = synthesizeInvestigation(done);
  assert.equal(done.status,'review_ready');
  assert.equal(done.steps.length,2);
  assert.equal(summary.counts.aligned_studies,2);
  assert.deepEqual(summary.alignment_groups[0].directions.decrease,['P2']);
  const wrongFactor = startInvestigation(store,knowledge,{...query,factor:'atmosphere',budget:1});
  const blocked = await runInvestigation(store,knowledge,'.',wrongFactor.id,{collect});
  assert.equal(blocked.status,'budget_reached');
  assert.equal(blocked.steps[0].result.finding.verdict,'undetermined');
  assert.equal(synthesizeInvestigation(blocked).counts.controlled_studies,0);
});

test('an unqualified η10 adopts the single requested reaction and cannot silently change it', t => {
  const {store,knowledge} = fixture(t);
  assert.equal(startInvestigation(store,knowledge,{...query,question:'析氢对照',metric:'eta10'}).metric,'HER eta10');
  assert.throws(()=>startInvestigation(store,knowledge,{...query,question:'析氢对照',metric:'OER eta10'}),/明确/);
  assert.throws(()=>startInvestigation(store,knowledge,{...query,min_studies:0}),/来源数/);
});

test('formula discovery uses verified target-phase ratios and preserves multiphase reading candidates',t=>{
  const {store,knowledge,records}=fixture(t,5);
  for (const s of records[0].record.draft.samples) s.phases[0].formula.raw=s.phases[0].formula.value='Ni2Fe4O8';
  for (const s of records[1].record.draft.samples) s.phases[0].formula.raw='ZnFe2O4';
  for (const s of records[2].record.draft.samples) s.phases.push({...structuredClone(s.phases[0]),local_id:'support',role:'support'});
  for (const s of records[3].record.draft.samples) s.phases[0].role='support';
  records[4].record.match_entries=[];
  const discovered=startInvestigation(store,knowledge,{question:'fixed ratio',metric:'η10',formula:'NiFe2O4',budget:2});
  assert.deepEqual(discovered.candidates.map(p=>p.ref.paper_id).sort(),['P1','P3']);
  assert.equal(Object.keys(discovered.candidates.find(p=>p.ref.paper_id==='P3').synthesis_samples).length,0);
  const composite=startInvestigation(store,knowledge,{question:'compare sources',metric:'η10',paper_id:'P3',min_studies:2});
  assert.ok(composite.formula);
  assert.deepEqual(composite.candidates.map(p=>p.ref.paper_id).sort(),['P1','P3']);
  assert.deepEqual(composite.candidates[0].synthesis_samples,{});
  const seeded=startInvestigation(store,knowledge,{question:'fixed ratio',metric:'η10',formula:'NiFe2O4',paper_id:'P1',samples:['A','B']});
  assert.equal(extendInvestigation(store,knowledge,seeded.id,{paper_id:'P1',samples:['A']}).candidates[0].samples[0],'A');
  assert.throws(()=>extendInvestigation(store,knowledge,seeded.id,{paper_id:'P2'}),/组成|目标相/);
  // For an explicit paper, contradictory source text remains inspectable but cannot define a formula cohort.
  const disputed=startInvestigation(store,knowledge,{question:'paper only',metric:'η10',paper_id:'P2',min_studies:2});
  assert.equal(disputed.formula,undefined);assert.deepEqual(disputed.candidates[0].synthesis_samples,{});
});

test('changing a frozen source never changes the tested paper revision or invents a result', async t => {
  const {store,knowledge,records} = fixture(t);
  const started = startInvestigation(store,knowledge,query);
  records[0].record.revision++;
  const result = await runInvestigation(store,knowledge,'.',started.id,{collect:async (_r,_k,input)=>missing(input)});
  assert.ok(result.steps[0].source_error);
  assert.equal(result.steps[0].result, undefined);
  assert.equal(result.steps[1].target.ref.paper_id, 'P2');
});

test('a researcher can recheck a restored source as a new attempt without overwriting the old evidence', async t => {
  const {store,knowledge} = fixture(t,1);
  const started = startInvestigation(store,knowledge,{...query,budget:1});
  const collect = async (_r,_k,input)=>missing(input);
  const first = await runInvestigation(store,knowledge,'.',started.id,{collect});
  assert.throws(()=>extendInvestigation(store,knowledge,started.id,{paper_id:'P1'}),/recheck/);
  extendInvestigation(store,knowledge,started.id,{paper_id:'P1',recheck:true,budget:2});
  const second = await runInvestigation(store,knowledge,'.',started.id,{collect});
  assert.deepEqual(second.steps[0],first.steps[0]);
  assert.equal(second.steps[1].target.attempt,2);
  assert.notEqual(second.steps[1].id,first.steps[0].id);
});

test('numerical hypotheses require one aligned endpoint and a controlled design, in preregistered orientation', () => {
  assert.equal(assessPaperEvidence({contrasts:[pair]},prediction).delta, 5);
  assert.equal(assessPaperEvidence({contrasts:[pair]},prediction).verdict, 'consistent');
  assert.equal(assessPaperEvidence({contrasts:[pair]},{...prediction,direction:'decrease'}).verdict, 'counterevidence');
  for (const contrasts of [[{...pair,confounded:true}], [pair,pair], [{...pair,unit:'V'}], [{...pair,comparable:false}]]) {
    assert.equal(assessPaperEvidence({contrasts},prediction).verdict,'undetermined');
  }
});

test('external discovery uses only the public query, retries a transport error and stores metadata apart from measurements', async t => {
  const {store,knowledge} = fixture(t, 1);
  const started = startInvestigation(store,knowledge,{...query,discovery_query:'published spinel overpotential'});
  const collect = async (_r,_k,input) => missing(input);
  const failed = await runInvestigation(store,knowledge,'.',started.id,{collect,discover:async()=>{throw new Error('offline');}});
  assert.equal(failed.discovery.last_error,'offline');
  let calls = 0;
  const discover = async (q,excludes) => {
    calls++;
    assert.equal(q,'published spinel overpotential');
    assert.ok(excludes.includes('10.1234/research-0'));
    return {query:q,source:'crossref',candidates:[{doi:'10.1000/demo',title:'Candidate',year:null,journal:null,url:'https://doi.org/10.1000/demo'}]};
  };
  const done = await runInvestigation(store,knowledge,'.',started.id,{collect,discover});
  assert.equal(done.status,'awaiting_evidence');
  assert.deepEqual(done.steps[0].result.evidence.observations,[]);
  assert.equal(done.discovery.result.candidates.length,1);
  await runInvestigation(store,knowledge,'.',started.id,{collect,discover});
  assert.equal(calls,1);
});

test('concurrent completion spends one step and preserves the first recorded result', async t => {
  const {store,knowledge} = fixture(t,1);
  const started = startInvestigation(store,knowledge,query);
  let enter, release;
  const entered = new Promise(resolve=>{enter=resolve;});
  const wait = new Promise(resolve=>{release=resolve;});
  const first = runInvestigation(store,knowledge,'.',started.id,{collect:async(_r,_k,input)=>{enter();await wait;return missing(input);}});
  await entered;
  const second = await runInvestigation(store,knowledge,'.',started.id,{collect:async(_r,_k,input)=>missing(input)});
  release();
  await assert.rejects(first,/另一个请求/);
  assert.equal(store.getInvestigation(started.id).revision,second.revision);
  assert.equal(second.steps.length,1);
});

test('an extraction failure stays resumable and returned evidence must belong to the frozen paper and samples', async t => {
  const {store,knowledge}=fixture(t,1);
  const started=startInvestigation(store,knowledge,{...query,budget:1});
  await assert.rejects(runInvestigation(store,knowledge,'.',started.id,{collect:async(_r,_k,input)=>({...missing(input),paper_id:'OTHER'})}), /冻结/);
  let reserved=store.getInvestigation(started.id);
  assert.equal(reserved.status,'running');
  assert.equal(reserved.steps[0].read_failures.count,1);
  assert.equal(reserved.steps[0].result,undefined);
  await assert.rejects(runInvestigation(store,knowledge,'.',started.id,{collect:async(_r,_k,input)=>({...missing(input),contrasts:[{...pair,metric_label:'η10'}]})}), /原文数值/);
  reserved=store.getInvestigation(started.id);
  assert.equal(reserved.steps[0].read_failures.count,2);
  const recovered=await runInvestigation(store,knowledge,'.',started.id,{collect:async(_r,_k,input)=>missing(input)});
  assert.equal(recovered.steps.length,1);
  assert.equal(recovered.steps[0].id,reserved.steps[0].id);
  assert.equal(recovered.steps[0].read_failures.count,2);
});

test('revision changes during source I/O discard that result while unrelated campaign updates survive',async t=>{
  const {store,knowledge,records}=fixture(t,1);
  const first=startInvestigation(store,knowledge,{...query,budget:1});
  const result=await runInvestigation(store,knowledge,'.',first.id,{collect:async(_r,_k,input)=>{
    const state=store.getInvestigation(first.id);
    state.warnings.push('separate confirmed change');
    store.updateInvestigation({...state,revision:state.revision+1},state.revision);
    return missing(input);
  }});
  assert.ok(result.warnings.includes('separate confirmed change'));assert.ok(result.steps[0].result);
  const stale=startInvestigation(store,knowledge,{...query,budget:1});
  const changed=await runInvestigation(store,knowledge,'.',stale.id,{collect:async(_r,_k,input)=>{
    records[0].record.revision++;return missing(input);
  }});
  assert.ok(changed.steps[0].source_error);assert.equal(changed.steps[0].result,undefined);
});

test('a genuine row from a different endpoint or a file outside the paper cannot decide the seed prediction',async t=>{
  const {store,knowledge,records}=fixture(t,1);
  const started=startInvestigation(store,knowledge,{...query,prediction,budget:1});
  const original=records[0].record.sources[0], source={...original,record_digest_status:'legacy_unpinned',pages_read:1,evidence_pages:[1]};
  const wrong=async(_root,_knowledge,input)=>{
    const result=missing(input);result.sources=[source];
    result.observations=['A','B'].map((sample_id,i)=>({sample_id,metric_label:'η1',endpoint:'η1',raw_value:String(i*5),value:i*5,unit:'mV',
      context:{reaction:'OER'},record_ref:input.record_ref,source_id:source.id,page:1,table:'T1',conflicts:[],evidence:[{source_id:source.id,page:1,quote:sample_id+' eta1'}]}));
    result.contrasts=[{...pair,control:'A',treatment:'B',metric_label:'η1',raw_delta:5,delta:5}];return result;
  };
  await assert.rejects(runInvestigation(store,knowledge,'.',started.id,{collect:wrong}),/端点|指标/);
  await assert.rejects(runInvestigation(store,knowledge,'.',started.id,{collect:async(_root,_knowledge,input)=>({...missing(input),
    sources:[{...source,path:'another-paper.pdf'}]})}),/原件|来源/);
  assert.equal(store.getInvestigation(started.id).steps[0].result,undefined);
});

test('operator feedback records actual conditions, file digest and deviation without replacing a frozen outcome', async t => {
  const {store} = fixture(t);
  const state = newInvestigation(store,{question:'影响？',metric:'η10',budget:1,candidates:[
    {ref:{paper_id:'P1',version:'verified',revision:2,verified_at:'v'},samples:['A','B'],doi:'',reason:'测试'}]});
  const planned = planMeasurement(store,state.id,{metric:'η10',protocol:'P',conditions:'C',prediction});
  const measurement = planned.measurements[0];
  const dir = await mkdtemp(join(tmpdir(),'spina-measurement-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const raw_file = join(dir,'instrument.txt');
  await writeFile(raw_file,'run 7, A=10 B=3');
  const reading={control:'A',treatment:'B',control_value:10,treatment_value:3,metric:'η10',unit:'mV',protocol:'P',actual_conditions:'C',raw_file};
  const got = await recordMeasurement(store,state.id,measurement.id,reading);
  assert.equal(got.measurements[0].result.finding.verdict,'counterevidence');
  assert.match(got.measurements[0].result.sha256,/^[a-f0-9]{64}$/);
  assert.equal((await recordMeasurement(store,state.id,measurement.id,reading)).revision,got.revision);
  await assert.rejects(recordMeasurement(store,state.id,measurement.id,{...reading,treatment_value:20}),/不能覆盖/);
  const next = planMeasurement(store,state.id,measurement.plan).measurements.at(-1);
  const changed = await recordMeasurement(store,state.id,next.id,{...reading,actual_conditions:'另一批次条件有变'});
  assert.equal(changed.status,'awaiting_evidence');
});

test('CLI opens the bundled knowledge snapshot and can inspect a persisted campaign in a fresh process',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'spina-investigation-cli-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={...process.env,SPINA_RESEARCH_DB:join(dir,'research.sqlite')};
  const started=await runJson('src/research.mjs',['start','--paper','SPINA-0202','--question','温度和气氛是否混杂？','--metric','eta10','--budget','1','--database','data/demo/spina.sqlite','--json'],{env});
  assert.equal(started.steps.length,1);
  assert.equal(started.steps[0].target.ref.paper_id,'SPINA-0202');
  const saved=await runJson('src/research.mjs',['status','--id',started.id,'--json'],{env});
  assert.deepEqual(saved,started);
});
