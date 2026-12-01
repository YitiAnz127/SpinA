import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { indexLocalLiterature, localLiteratureStatus, searchLocalLiterature, verifyLocalLiterature } from '../src/literature/local-index.ts';
import { registerLiteratureTools } from '../src/literature/tools.ts';
import { syncLiteratureCorpus } from '../src/literature/corpus.ts';

const project = process.cwd(), base = resolve(project, '.runtime/tests');
const paper = { paper_id: 'FIX-1', doi: '10.1100/fixture', title: 'A paper fixture' };
const body = { kind: 'body', path: 'data/paper/body.pdf' };
const si = { kind: 'si', path: 'data/paper/si.pdf' };

test('corpus sync selects one revision, retains missing SI, enforces bound digests, and resumes by paper ID', async t => {
  const root = await workspace(t);
  await writeFile(join(root,body.path),pdf(['A spinel sample was calcined in air for a controlled study.']));
  const item = (id, sources, version='verified') => ({version,record:{paper:{...paper,paper_id:id},sources,revision:2,verified_at:'when'}});
  const records = [item('FIX-1',[si],'uncertain'),item('FIX-2',[{...body,sha256:'0'.repeat(64)}]),
    item('FIX-1',[body,{...si,path:'data/paper/missing.pdf'}])];
  const knowledge = {readPublishedVersions:()=>({records,warnings:[]})};
  const dry = await syncLiteratureCorpus(root,knowledge,{plan:true,limit:1});
  assert.equal(dry.counts.ready,1);
  assert.equal(dry.next_after,'FIX-1');
  assert.equal((await localLiteratureStatus(root)).index_available,false);
  const stalePlan = await syncLiteratureCorpus(root,knowledge,{plan:true,after:dry.next_after});
  assert.equal(stalePlan.counts.ready,0);
  assert.equal(stalePlan.counts.failed,1);
  assert.equal(stalePlan.batch_coverage_complete,false);
  assert.match(stalePlan.entries[0].sources[0].reason,/SHA-256/);
  assert.equal((await localLiteratureStatus(root)).index_available,false);
  const first = await syncLiteratureCorpus(root,knowledge,{limit:1});
  assert.equal(first.counts.indexed,1);
  assert.equal(first.counts.unavailable,1);
  assert.equal(first.batch_coverage_complete,false);
  assert.equal(first.entries[0].record_ref.version,'verified');
  const repeated = await syncLiteratureCorpus(root,knowledge,{limit:1});
  assert.equal(repeated.counts.reused,1);
  const next = await syncLiteratureCorpus(root,knowledge,{after:first.next_after});
  assert.equal(next.counts.failed,1);
  assert.match(next.entries[0].sources[0].reason,/SHA-256/);
  assert.equal((await localLiteratureStatus(root)).sources,1);
});

// Single stream / page, with true PDF page numbers and byte offsets.
function pdf(lines) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${lines.map((_,i) => (4 + 2*i) + ' 0 R').join(' ')}] /Count ${lines.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (const line of lines) {
    const contents = `BT /F1 11 Tf 40 680 Td (${line.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /MediaBox [0 0 700 700] /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(contents)} >>\nstream\n${contents}\nendstream`);
  }
  let file = '%PDF-1.4\n'; const offsets = [0];
  for (const [i, obj] of objects.entries()) { offsets.push(Buffer.byteLength(file)); file += `${i+1} 0 obj\n${obj}\nendobj\n`; }
  const xref = Buffer.byteLength(file);
  file += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(o => String(o).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return file;
}

async function workspace(t) {
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'local-literature-'));
  t.after(async () => {
    const sub = relative(base, root);
    assert.ok(!isAbsolute(sub) && sub.startsWith('local-literature-') && !sub.includes('..'));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(resolve(root,'data/paper'), { recursive: true });
  return root;
}

test('unindexed read and status create neither a file nor directory; ordinary Agent tool supports local', async t => {
  const root = await workspace(t), indexPath = 'other/pages.sqlite';
  const absent = await searchLocalLiterature(root, { query: 'NiCo₂O₄', paper_id: 'FIX-1' }, { indexPath });
  assert.equal(absent.index_available, false); assert.deepEqual(absent.hits, []);
  assert.equal((await localLiteratureStatus(root, {}, {indexPath})).index_available, false);
  assert.equal(existsSync(resolve(root, 'other')), false);
  let tool; registerLiteratureTools({ registerTool: def => { tool = def; } });
  const reply = await tool.execute('test', { backend: 'local', query: 'science' }, undefined, undefined, { cwd: root });
  assert.equal(reply.details.index_available, false);
  assert.equal(existsSync(resolve(root, 'data/literature')), false);
});

test('actual PDF pages use Chinese/English retrieval, chemistry normalization, a literal query and source scopes', async t => {
  const root = await workspace(t);
  await writeFile(resolve(root,body.path), pdf([
    'An ordinary introduction with a historical bibliography and acknowledgements.',
    'For these spinel samples, the calcination atmosphere and the reactor temperature were reported.',
    'Catalyst NiCo 2 O 4 was measured for OER; the overpotential at eta10 was compared against bare oxide.',
  ]));
  await writeFile(resolve(root,si.path), pdf(['Supporting information for the spinel catalyst. Calibration and inert gas are documented.']));
  const manifest = { ...paper, sources: [body,si] };
  const added = await indexLocalLiterature(root, manifest);
  assert.deepEqual(added.map(d => [d.kind,d.pages,d.reused]), [['body',3,false],['si',1,false]]);
  assert.ok((await indexLocalLiterature(root, manifest)).every(d=>d.reused));
  const find = (query, filters={}, options={}) => searchLocalLiterature(root, { query, ...filters }, options);
  const synthesis = await find('煅烧气氛', { paper_id: 'FIX-1', source_kind: 'body' });
  assert.equal(synthesis.scope.available_sources, 1);
  assert.deepEqual(synthesis.hits[0].pages, [2]); assert.match(synthesis.hits[0].passage, /calcination atmosphere/);
  const chem = await find('NiCo₂O₄', {}, { paperIds:['FIX-1'] });
  assert.equal(chem.hits[0].pages[0],3); assert.match(chem.hits[0].passage,/NiCo 2 O 4/);
  assert.match(chem.hits[0].source.sha256,/^[a-f0-9]{64}$/);
  assert.deepEqual((await find('spinel', { source_kind:'si' })).hits.map(h=>h.source.kind), ['si']);
  assert.deepEqual((await find('overpotential', { paper_id:'OTHER' })).hits, []);
  assert.deepEqual((await find('overpotential', {}, { paperIds:[] })).hits, []);
  assert.deepEqual((await find('overpotential', {}, { paperIds:['OTHER'] })).hits, []);
  assert.deepEqual((await find('"***" OR NEAR NOT :')).hits, []);
  assert.ok((await find('过电位 " OR * -NEAR()')).hits.some(h=>h.pages[0]===3));
  assert.equal((await localLiteratureStatus(root)).pages,4);
});

test('duplicate bytes share pages, stale/deleted bytes never return old evidence and reindex replaces orphan pages', async t => {
  const root = await workspace(t);
  const copy = { path:'data/paper/other-name.pdf', kind:'body' };
  const one = pdf(['Spinel tested under argon. Distinctive oldmarker numerical experiment.']);
  const changed = pdf(['Spinel measured with a reformulated test. Distinctive newmarker protocol.']);
  const file = resolve(root,body.path), alias = resolve(root,copy.path); await writeFile(file,one); await copyFile(file,alias);
  await indexLocalLiterature(root, { ...paper, sources:[body,copy] });
  assert.equal((await localLiteratureStatus(root)).sources,1);
  const q = (query) => searchLocalLiterature(root,{ query, paper_id:paper.paper_id });
  assert.equal((await q('oldmarker')).hits.length,1);
  await writeFile(file,changed);
  assert.equal((await q('oldmarker')).hits[0].source.path,copy.path);
  const inspected = await verifyLocalLiterature(root, {paper_id:paper.paper_id});
  assert.equal(inspected.verification.available_sources,1);
  assert.deepEqual(inspected.documents[0].path_checks.map(c => [c.path,c.status]), [[body.path,'changed'],[copy.path,'matched']]);
  assert.match(inspected.documents[0].path_checks[0].sha256,/^[a-f0-9]{64}$/);
  assert.notEqual(inspected.documents[0].path_checks[0].sha256,inspected.documents[0].sha256);
  await rm(alias);
  const stale = await q('oldmarker'); assert.deepEqual(stale.hits,[]); assert.equal(stale.scope.available_sources,0);
  const broken = await verifyLocalLiterature(root, {knowledge_id:inspected.documents[0].knowledge_id});
  assert.equal(broken.verification.unavailable_sources,1);
  assert.equal(broken.documents[0].path_checks[1].status,'unavailable');
  await indexLocalLiterature(root,{ ...paper,sources:[body] });
  assert.deepEqual((await q('oldmarker')).hits,[]); assert.deepEqual((await q('newmarker')).hits.map(h=>h.pages[0]),[1]);
  // Move the remaining logical alias to the new bytes, releasing the old index rows.
  await writeFile(alias,changed); await indexLocalLiterature(root, { ...paper,sources:[copy,body] });
  assert.equal((await localLiteratureStatus(root)).pages,1); assert.equal((await q('newmarker')).hits.length,1);
  await assert.rejects(indexLocalLiterature(root,{...paper,sources:[{kind:'body',path:'../foreign.pdf'}]}));
  await assert.rejects(q(' '),/有效/);
});

test('CLI status --verify reports a missing local index without creating it', async t => {
  const root = await workspace(t), indexPath = join(root,'absent','index.sqlite');
  const cli = spawnSync(process.execPath, ['src/literature.mjs','status','--verify','--index-path',indexPath], {
    cwd: project, encoding: 'utf8',
    env: {...process.env, SPINA_WEKNORA_URL:'https://unused.invalid', SPINA_WEKNORA_KB_ID:'unused', SPINA_WEKNORA_API_KEY:'unused'},
  });
  assert.equal(cli.status,1);
  const result = JSON.parse(cli.stdout);
  assert.equal(result.index_available,false);
  assert.deepEqual(result.documents,[]);
  assert.equal(result.verification.available_sources,0);
  assert.equal(existsSync(join(root,'absent')),false);
});

test('candidate paper scope applies before limit; failed second source leaves no partial paper and foreign DB is preserved', async t => {
  const root = await workspace(t);
  const p2 = { paper_id:'FIX-2', doi:'10.1100/b',title:'Second',sources:[{kind:'body',path:'data/paper/two.pdf'}] };
  await writeFile(resolve(root,body.path),pdf(['The catalyst was calcined and the OER overpotential was quantified.']));
  await writeFile(resolve(root,p2.sources[0].path),pdf(['Overpotential overpotential overpotential overpotential. The instrument was recorded.']));
  await assert.rejects(indexLocalLiterature(root,{...paper,sources:[body,si]}));
  assert.equal((await localLiteratureStatus(root)).sources,0);
  await indexLocalLiterature(root,{...paper,sources:[body]}); await indexLocalLiterature(root,p2);
  await assert.rejects(indexLocalLiterature(root,{...p2,paper_id:paper.paper_id}),/其他 DOI/);
  const query = {query:'overpotential',limit:1};
  const selected = await searchLocalLiterature(root,query,{paperIds:['FIX-1']});
  assert.equal(selected.hits[0].source.paper_id,'FIX-1');
  const foreignPath = resolve(root,'knowledge.sqlite'), foreign = new DatabaseSync(foreignPath);
  foreign.exec('CREATE TABLE papers(x); INSERT INTO papers VALUES(7)'); foreign.close();
  await assert.rejects(indexLocalLiterature(root,{...paper,sources:[body]},{indexPath:foreignPath}),/不是兼容/);
  const unchanged=new DatabaseSync(foreignPath,{readOnly:true});
  assert.equal(unchanged.prepare('SELECT x FROM papers').get().x,7); unchanged.close();
});

test('real PDF is reachable from CLI --paper and read-only demo DB, and default local lookup returns the table page', {
  skip: !existsSync(resolve(project,'data/demo/spina.sqlite')) || !existsSync(resolve(project,'data/paper/10.3390_ma13183918.pdf')),
},async t=>{
  const temp=await workspace(t), indexPath=join(temp,'cli-pages.sqlite');
  const env={...process.env};
  for(const key of ['SPINA_WEKNORA_URL','SPINA_WEKNORA_KB_ID','SPINA_WEKNORA_API_KEY','SPINA_WEKNORA_INGEST_KEY']) delete env[key];
  const cli=(args)=>JSON.parse(execFileSync(process.execPath,['--disable-warning=ExperimentalWarning','src/literature.mjs',...args,'--index-path',indexPath],{cwd:project,encoding:'utf8',env}));
  const indexed=cli(['index','--backend','local','--paper','SPINA-0202','--database','data/demo/spina.sqlite']);
  assert.equal(indexed[0].pages,12);
  const verified=cli(['status','--verify','--paper','SPINA-0202']);
  assert.equal(verified.verification.available_sources,new Set(indexed.map(d=>d.knowledge_id)).size);
  assert.ok(verified.documents.some(d=>d.knowledge_id===indexed[0].knowledge_id && d.path_checks.some(p=>p.sha256===indexed[0].sha256)));
  const found=cli(['search','η10 过电位','--paper','SPINA-0202','--limit','4']);
  assert.equal(found.backend,'local'); assert.ok(found.hits.some(h=>h.pages[0]===8));
  assert.ok(found.hits.every(h=>h.source.sha256===indexed[0].sha256 && h.passage.length>0));
});
