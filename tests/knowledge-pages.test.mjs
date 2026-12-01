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
