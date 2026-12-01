import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';
import { loadKnowledgeCorpus, presentKnowledgeHits, searchKnowledge } from '../src/knowledge-discovery.ts';
import { registerKnowledgeTools } from '../src/knowledge-tools.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'spina-discovery-'));
  const store = await ExperimentStore.open(root);
  function add(id, n) {
    const samples = Array.from({length:n},(_,i) => makeSample({id:'specimen-'+i}));
    for (const sample of samples) {
      sample.method.raw = sample.method.value = 'ultrasonication';
      sample.method.evidence = [{source_id:'src_1',page:4,quote:'Ultrasonication dispersed the powder.'}];
    }
    const row = makeRecord({paperId:id,samples});
    row.paper.doi = '10.2345/'+id;
    store.publish(row,store.getPaperState(id));
  }
  add('STUDY-A',4);
  add('STUDY-B',1);
  t.after(async () => { store.close(); await rm(root,{recursive:true,force:true}); });
  return {root,store,add,db:join(root,'data/distillation/spina.sqlite')};
}

test('a Chinese knowledge query discovers different studies and preserves exact sample/field/page links',async t => {
  const f = await fixture(t);
  const corpus = await loadKnowledgeCorpus(f.db,{pagesPath:''});
  assert.equal(searchKnowledge(corpus,'超声',{mode:'lexical'}).hits.length,0);
  const rows = searchKnowledge(corpus,'超声',{mode:'diverse',limit:2}).hits;
  assert.equal(new Set(rows.map(row=>row.doi)).size,2);
  for (const row of presentKnowledgeHits(rows)) {
    assert.equal(row.source_id,'src_1');
    assert.equal(row.source_kind,'body');
    assert.equal(row.page,4);
    assert.ok(row.fields.some(field=>field.field_path === 'samples.'+row.sample_id+'.method'));
    assert.equal(row.quote,'Ultrasonication dispersed the powder.');
  }
  const scoped = await loadKnowledgeCorpus(f.db,{paperIds:['STUDY-B'],pagesPath:''});
  assert.deepEqual([...new Set(searchKnowledge(scoped,'ultrasonication').hits.map(hit =>hit.paper_id))],['STUDY-B']);
});

test('literal PDF passages keep their file/page identity and do not acquire a sample from page co-occurrence',async t => {
  const f = await fixture(t), path = join(f.root,'pages.jsonl');
  const sha = createHash('sha256').update(await readFile(f.db)).digest('hex');
  const header = {format:'spina-knowledge-pages-v1',database_sha256:sha};
  const page = {paper_id:'STUDY-B',source_id:'src_1',source_kind:'body',path:'data/paper/fixture.pdf',
    sha256:'a'.repeat(64),page:3,text:'Specimen A and B are shown. The ferrimagnetic arrangement was measured using polarized neutrons.'};
  const put = async () => writeFile(path,[header,page].map(item=>JSON.stringify(item)).join('\n')+'\n');
  await put();
  const corpus = await loadKnowledgeCorpus(f.db,{pagesPath:path});
  for (const mode of ['lexical','focused','diverse']) {
    const hit = searchKnowledge(corpus,'ferrimagnetic neutrons',{mode,limit:1}).hits[0];
    assert.equal(hit.paper_id,'STUDY-B');
    assert.equal(hit.sample_id,'');
    assert.equal(hit.part,'pdf_passage');
    assert.equal(hit.page,3);
    assert.equal(hit.quote,page.text);
    assert.equal(searchKnowledge(corpus,'neutrons',{mode,source_kind:'si'}).hits.length,0);
  }
  header.database_sha256='d'.repeat(64);
  await put();
  await assert.rejects(loadKnowledgeCorpus(f.db,{pagesPath:path}),/版本不匹配/);
});

test('the session tool notices a new publication in the same database',async t => {
  const f = await fixture(t), tools = new Map();
  registerKnowledgeTools({registerTool:tool=>tools.set(tool.name,tool)},f.db);
  const tool = tools.get('discover_knowledge_evidence');
  const query = async () => (await tool.execute('id',{query:'超声',limit:6},undefined,undefined,{cwd:f.root})).details;
  assert.equal((await query()).corpus.papers,2);
  f.add('STUDY-C',1);
  assert.equal((await query()).corpus.papers,3);
});
