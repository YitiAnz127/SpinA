import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadKnowledgePages, readKnowledgePage } from '../src/knowledge-pages.ts';

test('page lookup preserves the exact attachment, page number and original substring', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'spina-page-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'pages.jsonl');
  const header = { format: 'spina-knowledge-pages-v1', database_sha256: '0'.repeat(64) };
  const base = { paper_id: 'paper', doi: '', title: 'fixture', page: 2, sha256: '1'.repeat(64) };
  const body = { ...base, source_id: 'src_1', path: 'body.pdf', source_kind: 'body', text: 'body text' };
  const si = { ...base, source_id: 'src_2', path: 'si.pdf', source_kind: 'si', text: 'line '.repeat(600) + 'hold for three hours' };
  const serialized = [header, body, si].map(x => JSON.stringify(x)).join('\n');
  await writeFile(file, serialized);
  const snapshot = await loadKnowledgePages(file);
  const needle = { paper_id: 'paper', source_id: 'src_2', page: 2, query: 'three hours' };
  const hit = readKnowledgePage(snapshot, needle);
  assert.equal(hit.source_kind, 'si');
  assert.match(hit.text, /three hours/);
  assert.equal(hit.text, si.text.slice(hit.text_offset));
  assert.throws(() => readKnowledgePage(snapshot, { ...needle, page: 1 }), /原页/);
  assert.throws(() => readKnowledgePage(snapshot, { ...needle, offset: si.text.length }), /offset/);
  await writeFile(file, serialized + '\n' + JSON.stringify(si));
  await assert.rejects(loadKnowledgePages(file), /重复/);
});

test('a phrase across a fixed window boundary outranks scattered introductory terms',()=>{
  const sentence='The NF was annealed to 300 \u000e C in a static argon environment for 1 h.';
  const text='The temperature and atmosphere methods for the argon process. '.repeat(16).padEnd(1380,' ') +
    sentence + ' Background of this material. '.repeat(50);
  const row={paper_id:'demo',source_id:'src_1',page:2,source_kind:'body',path:'demo.pdf',sha256:'1'.repeat(64),text};
  const snapshot={bySource:new Map([[JSON.stringify(['demo','src_1']),new Map([[2,row]])]])};
  const result=readKnowledgePage(snapshot,{paper_id:'demo',source_id:'src_1',page:2,
    query:'The NF was annealed to 300 °C in a static argon environment for 1 h.'});
  assert.ok(result.text.includes(sentence));
  assert.equal(result.text,text.slice(result.text_offset,result.text_offset+1400));
});
