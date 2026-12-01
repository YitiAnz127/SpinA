import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ResearchStore } from '../src/research/store.ts';
import { startResearchReplay } from '../src/research/replay.ts';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spina-research-store-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return dir;
}
function createDb(path, sql) {
  const db = new DatabaseSync(path);
  try { if (sql) db.exec(sql); } finally { db.close(); }
}

test('bounded investigation pages preserve the unbounded legacy list and sort equal timestamps by ID', t => {
  const store = ResearchStore.inMemory(); t.after(() => store.close());
  const at = '2026-11-01T00:00:00.000Z';
  for (let n=106; n>=0; n--) store.createInvestigation({
    id:'inv_' + String(n).padStart(3,'0'), revision:1, updated_at:n===106?'2026-11-02T00:00:00.000Z':at,
    created_at:at, question:n===1?'100%_纯度如何？':'温度条件 ' + n, metric:'η10', budget:1,
    formula:n % 2?'NiCo₂O₄':'CoFe2O4', status:n % 3?'ready':'review_ready', steps:[{}], measurements:[],
  });
  const all=store.listInvestigations(), page=store.pageInvestigations();
  assert.equal(all.length,107);
  assert.deepEqual(Object.keys(all[0]).sort(),['id','question','status','steps','updated_at']);
  assert.equal(page.results.length,20); assert.equal(page.total,107); assert.equal(page.limit,20); assert.equal(page.offset,0);
  assert.equal(page.has_more,true); assert.equal(page.next_offset,20);
  assert.equal(page.results[0].id,'inv_106');
  assert.deepEqual(page.results.map(s=>s.id),all.slice(0,20).map(s=>s.id));
  const final=store.pageInvestigations({offset:100,limit:10});
  assert.equal(final.results.length,7); assert.equal(final.total,107); assert.equal(final.next_offset,null);
  const out=store.pageInvestigations({offset:150});
  assert.equal(out.total,107); assert.deepEqual(out.results,[]); assert.equal(out.has_more,false);
  const formula=store.pageInvestigations({query:' ＮｉＣｏ2Ｏ4 ',status:'ready',limit:2,offset:2});
  const eligible=all.filter(s=>s.status==='ready' && Number(s.id.slice(-3))%2);
  assert.equal(formula.total,eligible.length);
  assert.deepEqual(formula.results.map(s=>s.id),eligible.slice(2,4).map(s=>s.id));
  assert.equal(formula.results[0].formula,'NiCo₂O₄');
  assert.equal(store.pageInvestigations({query:'100%_纯'}).total,1);
  assert.equal(store.pageInvestigations({query:'不存在'}).total,0);
  assert.equal(store.pageInvestigations({query:'温度'}).total,106);
  for (const options of [{limit:0},{limit:101},{limit:1.2},{offset:-1},{offset:Number.MAX_SAFE_INTEGER+1},{status:'unknown'},{query:3}])
    assert.throws(()=>store.pageInvestigations(options));
});

test('read-only empty and historical observations-only stores return an empty page without migration', async t => {
  const dir=temporary(t);
  for (const [name,sql] of [
    ['empty',''],
    ['legacy',`CREATE TABLE observations (observation_id TEXT PRIMARY KEY, paper_id TEXT, sample_id TEXT, metric TEXT,
      value_json TEXT, unit TEXT, method TEXT, context_json TEXT, evidence_json TEXT, provenance TEXT, created_at TEXT)`],
  ]) {
    const path=join(dir,name+'.sqlite'); createDb(path,sql);
    const original=readFileSync(path);
    const reader=await ResearchStore.openFile(path,true);
    try {
      assert.deepEqual(reader.listInvestigations(),[]);
      assert.deepEqual(reader.pageInvestigations({query:'找',limit:3,offset:4}),
        {results:[],total:0,offset:4,limit:3,has_more:false,next_offset:null});
    } finally {reader.close();}
    assert.deepEqual(readFileSync(path),original);
    const writer=await ResearchStore.openFile(path);
    try {assert.deepEqual(writer.pageInvestigations().results,[]);} finally {writer.close();}
    const migrated=new DatabaseSync(path,{readOnly:true});
    try {
      assert.ok(migrated.prepare('PRAGMA application_id').get().application_id);
      assert.ok(migrated.prepare("SELECT name FROM sqlite_schema WHERE name='investigations'").get());
    } finally {migrated.close();}
  }
});

test('both read and write openings reject foreign SQLite owners without adding research tables or changing their bytes', async t => {
  const dir=temporary(t), replay=join(dir,'replay.sqlite'), csv=join(dir,'measurements.csv');
  writeFileSync(csv,'metal_initial_conc,metal_mmol,K2CO3_initial_conc,rate,precipitation_order,FeCl3,XRD,singlephase\n1,1,1,1,0,0,,FALSE');
  startResearchReplay({runPath:replay,csvPath:csv,seed:1,budget:1});
  const knowledge=join(dir,'knowledge.sqlite'), pages=join(dir,'pages.sqlite'), unrelated=join(dir,'other.sqlite');
  createDb(knowledge,'CREATE TABLE papers (id INTEGER)');
  createDb(pages,'CREATE TABLE local_documents (id INTEGER); PRAGMA application_id=0x53504c49');
  createDb(unrelated,'CREATE TABLE observations (id INTEGER, text TEXT)');
  const versioned = join(dir,'versioned-empty.sqlite');
  createDb(versioned,'PRAGMA user_version=12');
  for (const path of [replay,knowledge,pages,unrelated,versioned]) {
    const before=readFileSync(path);
    for(const mode of [true,false]) await assert.rejects(ResearchStore.openFile(path,mode),/研究产物库|单独的研究库/);
    assert.deepEqual(readFileSync(path),before);
    const db=new DatabaseSync(path,{readOnly:true});
    try {assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='investigations'").get(),undefined);}
    finally{db.close();}
  }
});
