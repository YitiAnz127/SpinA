import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { ResearchStore } from '../src/research/store.ts';
import { newInvestigation, saveInvestigation } from '../src/research/investigation.ts';
import { registerInvestigationTools } from '../src/investigation-tools.ts';
import { run, root } from './helpers/cli.mjs';

test('CLI and Pi export the same complete research revision without changing it or overwriting a report', async t => {
  const base = resolve(root,'.runtime/tests');
  await mkdir(base,{recursive:true});
  const dir = await mkdtemp(join(base,'dossier-'));
  t.after(async()=>{assert.equal(relative(base,dir).startsWith('dossier-'),true);await rm(dir,{recursive:true,force:true});});
  const path = join(dir,'research.sqlite'), dest = join(dir,'experiment.md');
  const store = await ResearchStore.openFile(path);
  const ref={paper_id:'P',version:'verified',revision:1,verified_at:'frozen'};
  const target={ref,samples:['A'],doi:'10.5555/example',reason:'指定'};
  const state = newInvestigation(store,{question:'温度 | 活性 <test>',metric:'eta10',budget:1,candidates:[target]});
  const source={id:'body',kind:'body',path:'data/paper/x.pdf',sha256:'a'.repeat(64),pages_read:18,evidence_pages:[1],record_digest_status:'matched',digest_note:'已核对'};
  const obs=Array.from({length:18},(_,i)=>({sample_id:'A',endpoint:'η10',value:i,raw_value:String(i),unit:'mV',context:{method:'LSV'},record_ref:ref,source_id:'body',page:1,table:'Table 1',conflicts:[],evidence:[{source_id:'body',page:1,quote:'table entry '+i}]}));
  state.steps.push({id:'s',planned_at:'time',target,expected:'查对照',prediction:null,result:{completed_at:'now',finding:{verdict:'undetermined',explanation:'缺对照'},evidence:{paper_id:'P',record_ref:ref,metric:'eta10',sample_ids:['A'],sources:[source],observations:obs,contrasts:[],gaps:['缺对照'],counterevidence:[],next_actions:[]}}});
  saveInvestigation(store,state);store.close();
  const env={...process.env,SPINA_RESEARCH_DB:path};
  const args=['report','--id',state.id];
  const stdout=await run('src/research.mjs',args,{env});
  assert.equal(stdout.code,0,stdout.stderr);
  assert.match(stdout.stdout,/table entry 17/);
  assert.match(stdout.stdout,/&lt;test&gt;/);
  assert.equal((await run('src/research.mjs',[...args,'--output',dest],{env})).code,0);
  assert.equal(await readFile(dest,'utf8'),stdout.stdout.replace(/\r\n/g,'\n'));
  assert.notEqual((await run('src/research.mjs',[...args,'--output',dest],{env})).code,0);
  const previous=process.env.SPINA_RESEARCH_DB;
  try {
    process.env.SPINA_RESEARCH_DB=path;
    const tools=new Map(); registerInvestigationTools({registerTool:d=>tools.set(d.name,d),registerCommand(){}});
    const get=tools.get('get_research_investigation');
    const doc=await get.execute('test',{id:state.id,view:'report'},undefined,undefined,{cwd:root});
    assert.equal(doc.content[0].text,await readFile(dest,'utf8'));
    assert.equal(doc.details.revision,2);
  } finally { if(previous===undefined)delete process.env.SPINA_RESEARCH_DB;else process.env.SPINA_RESEARCH_DB=previous; }
});
