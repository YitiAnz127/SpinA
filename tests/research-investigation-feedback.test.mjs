import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResearchStore } from '../src/research/store.ts';
import { newInvestigation, saveInvestigation, planMeasurement, recordMeasurement } from '../src/research/investigation.ts';
import { reviseInvestigationHypotheses } from '../src/research/investigation-hypotheses.ts';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'spina-feedback-'));
  const raw_file = join(dir, 'instrument.csv');
  await writeFile(raw_file, 'sample,current\nA,0.3\nB,0.4\n','utf8');
  const store = await ResearchStore.openFile(join(dir,'research.sqlite'));
  t.after(async () => {store.close(); await rm(dir,{recursive:true,force:true});});
  const ref = {paper_id:'P1',version:'verified',revision:1,verified_at:'2026-01-01'};
  let state = newInvestigation(store,{question:'Distinguish two mechanisms',metric:'current',budget:1,
    candidates:[{ref,samples:['A','B'],doi:'10.1000/p1',reason:'fixture'}]});
  const quote={source_id:'body',page:2,quote:'A: 1 mA',location:'Table 1',basis:'page_text'};
  state.steps.push({id:'paper-step',target:state.candidates[0],planned_at:state.created_at,expected:'read',prediction:null,
    result:{completed_at:state.created_at,finding:{verdict:'undetermined',explanation:'missing B'},evidence:{
      paper_id:'P1',metric:'current',record_ref:ref,sample_ids:['A','B'],sources:[{id:'body',evidence_pages:[2],pages_read:3,record_digest_status:'matched'}],
      observations:[{sample_id:'A',endpoint:'current',source_id:'body',page:2,raw_value:'1',value:1,unit:'mA',table:'Table 1',
        evidence:[quote],conflicts:[],record_ref:ref}],contrasts:[],gaps:[],counterevidence:[],next_actions:[]}}});
  state=saveInvestigation(store,state);
  const alternatives = [
    {statement:'surface contribution',expected:'no difference',outcome:'higher'},
    {statement:'intrinsic contribution',expected:'higher for B',outcome:'no difference'},
    {statement:'curve change',expected:'bimodal',outcome:'single peak'},
  ].map(h=>({statement:h.statement,evidence:[{sample_id:'A',source_id:'body',page:2,endpoint:'current'}],
    predicts:[{observable:'normalized current',expected:h.expected}],falsifiers:[{observation:'normalized current',outcome:h.outcome}]}));
  state=reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:alternatives});
  const revision=state.hypothesis_revisions[0];
  const plan={metric:'normalized current',conditions:'same batch, fresh electrodes',protocol:'protocol P',
    prediction:{control:'A',treatment:'B',direction:'increase',unit:'mA',tolerance:.1},hypothesis_id:revision.hypotheses[1].hypothesis_id};
  const reading={control:'A',treatment:'B',control_value:.3,treatment_value:.4,metric:plan.metric,unit:'mA',protocol:plan.protocol,
    actual_conditions:plan.conditions,raw_file};
  return {store,state,revision,plan,reading,alternatives,dir};
}

test('an instrument result assesses the frozen competing predictions, falsifiers and equality boundary apart from mechanism', async t => {
  const {store,state,revision,plan,reading,alternatives}=await fixture(t);
  const locked=planMeasurement(store,state.id,plan), measurement=locked.measurements[0];
  assert.equal(measurement.hypothesis_test.revision_id,revision.id);
  const revised=structuredClone(alternatives);revised[1].predicts[0].expected='lower';
  const inFlight=recordMeasurement(store,state.id,measurement.id,reading);
  const later=reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:revised});
  const result=await inFlight;
  assert.equal(result.hypothesis_revisions.length,2);
  assert.equal(result.revision,later.revision+1);
  const saved=result.measurements[0].result, assessment=saved.hypothesis_assessment;
  assert.equal(saved.finding.delta,.1);
  assert.equal(saved.finding.verdict,'counterevidence');
  assert.equal(assessment.actual_direction,'within_tolerance');
  assert.equal(assessment.revision_id,revision.id);
  assert.equal(assessment.raw_sha256,saved.sha256);
  assert.equal(assessment.mechanism_verdict,'undetermined');
  assert.deepEqual(assessment.hypotheses.map(h=>h.prediction_verdict),['consistent','counterevidence','undetermined']);
  assert.deepEqual(assessment.hypotheses.map(h=>h.falsifiers[0].status),['not_observed','observed','undetermined']);
  assert.equal(assessment.contrasts.find(p=>p.a===revision.hypotheses[0].hypothesis_id && p.b===revision.hypotheses[1].hypothesis_id).status,'one_matches');
  assert.deepEqual(store.getInvestigation(state.id).measurements[0].result,saved);
});

test('deviating protocol and legacy plans keep numeric findings separate from retrospective hypothesis interpretation',async t=>{
  const {store,state,plan,reading}=await fixture(t);
  const first=planMeasurement(store,state.id,plan).measurements[0];
  let saved=(await recordMeasurement(store,state.id,first.id,{...reading,protocol:'different'})).measurements[0].result;
  assert.equal(saved.finding.verdict,'undetermined');
  assert.deepEqual(saved.deviations.map(d=>d.field),['protocol']);
  assert.ok(saved.hypothesis_assessment.hypotheses.every(h=>h.prediction_verdict==='undetermined'));
  const old=planMeasurement(store,state.id,plan); const next=old.measurements.at(-1);delete next.hypothesis_test;saveInvestigation(store,old);
  saved=(await recordMeasurement(store,state.id,next.id,reading)).measurements.at(-1).result;
  assert.equal(saved.hypothesis_assessment.hypotheses.length,0);
  assert.equal(saved.hypothesis_assessment.mechanism_verdict,'undetermined');
  assert.match(saved.hypothesis_assessment.limitations.join(' '),/事前|旧/);
});

test('identical retries return the existing plan/result; keyed retries cannot make accidental replicates',async t=>{
  const {store,state,plan,reading}=await fixture(t);
  const keyed={...plan,request_id:'batch-1-planning'};
  const original=planMeasurement(store,state.id,keyed);
  assert.equal(planMeasurement(store,state.id,keyed).revision,original.revision);
  assert.throws(()=>planMeasurement(store,state.id,{...keyed,conditions:'changed'}),/相同|重复|已使用/);
  const mid=original.measurements[0].id;
  const [one,two]=await Promise.all([recordMeasurement(store,state.id,mid,reading),recordMeasurement(store,state.id,mid,reading)]);
  assert.equal(one.revision,two.revision);
  assert.equal(planMeasurement(store,state.id,keyed).measurements.length,1);
  const again=planMeasurement(store,state.id,{...plan,request_id:'deliberate-repeat'}).measurements.at(-1);
  const saved=(await recordMeasurement(store,state.id,again.id,reading)).measurements.at(-1).result;
  assert.deepEqual(saved.same_attachment_measurement_ids,[mid]);
});

test('a subsequent hypothesis revision can cite the original instrument receipt only within its own source step',async t=>{
  const {store,state,plan,reading,alternatives}=await fixture(t);
  const m=planMeasurement(store,state.id,plan).measurements[0];
  const updated=structuredClone(alternatives); updated[0].measurement_ids=[m.id];
  assert.throws(()=>reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:updated}),/实测|测量/);
  const recorded=await recordMeasurement(store,state.id,m.id,reading);
  const revised=reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:updated});
  const link=revised.hypothesis_revisions.at(-1).hypotheses[0].measurement_evidence[0];
  assert.equal(link.measurement_id,m.id);assert.equal(link.raw_sha256,recorded.measurements[0].result.sha256);
  assert.equal(link.provenance,'operator_reported');
  assert.equal(link.source_revision_id,state.hypothesis_revisions[0].id);
  assert.equal(revised.hypothesis_revisions.length,2);
  assert.equal(reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:updated}).revision,revised.revision);
  updated[0].measurement_ids=['imaginary'];
  assert.throws(()=>reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:updated}),/实测|测量/);
});

test('failed attachment reads and cancelled submissions preserve the reservation, and changed bytes cannot overwrite a receipt',async t=>{
  const {store,state,plan,reading,dir}=await fixture(t), pending=planMeasurement(store,state.id,plan), m=pending.measurements[0];
  await assert.rejects(recordMeasurement(store,state.id,m.id,{...reading,raw_file:join(dir,'missing.csv')}),/ENOENT/);
  const empty=join(dir,'empty.csv'); await writeFile(empty,'');
  await assert.rejects(recordMeasurement(store,state.id,m.id,{...reading,raw_file:empty}),/非空/);
  const controller=new AbortController(), stop=new Error('cancelled');controller.abort(stop);
  await assert.rejects(recordMeasurement(store,state.id,m.id,reading,{signal:controller.signal}),err=>err===stop);
  assert.equal(store.getInvestigation(state.id).revision,pending.revision);
  const saved=await recordMeasurement(store,state.id,m.id,reading);
  await writeFile(reading.raw_file,'a changed result');
  await assert.rejects(recordMeasurement(store,state.id,m.id,reading),/不能覆盖/);
  assert.deepEqual(store.getInvestigation(state.id).measurements[0].result,saved.measurements[0].result);
});

test('the named control reverses the direction and a different endpoint cannot assess a mechanism',async t=>{
  const {store,state,plan,reading,alternatives}=await fixture(t);
  alternatives[0].predicts[0].expected='higher for A';
  alternatives[0].falsifiers[0].outcome='lower for A';
  alternatives[1].predicts[0].observable='normalized mass';
  const revised=reviseInvestigationHypotheses(store,state.id,{step_id:'paper-step',hypotheses:alternatives}).hypothesis_revisions.at(-1);
  const locked=planMeasurement(store,state.id,{...plan,hypothesis_id:revised.hypotheses[0].hypothesis_id});
  const result=(await recordMeasurement(store,state.id,locked.measurements[0].id,{...reading,control_value:3,treatment_value:1})).measurements[0].result;
  assert.equal(result.finding.verdict,'counterevidence');
  assert.equal(result.hypothesis_assessment.hypotheses[0].prediction_verdict,'consistent');
  assert.equal(result.hypothesis_assessment.hypotheses[1].prediction_verdict,'undetermined');
  assert.equal(result.hypothesis_assessment.hypotheses[0].falsifiers[0].status,'not_observed');
  assert.equal(result.hypothesis_assessment.mechanism_verdict,'undetermined');
});
