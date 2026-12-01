import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { indexLiterature, literatureStatus, searchLiterature } from '../src/literature/weknora.ts';
import { createHash } from 'node:crypto';

const config = { baseUrl: 'http://127.0.0.1:8080', kbId: 'pilot', apiKey: 'test-token' };

test('indexes explicit body and SI separately and returns only hits tied to the indexed local PDF version', async t => {
  const base = fileURLToPath(new URL('../.runtime/tests/', import.meta.url));
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'literature-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'data/paper'), { recursive: true });
  await writeFile(join(root, 'data/paper/body.pdf'), '%PDF-1.7 body');
  await writeFile(join(root, 'data/paper/si.pdf'), '%PDF-1.7 SI');
  await writeFile(join(root, 'outside.pdf'), '%PDF-1.7 private');
  const paper = { paper_id: 'TEST-1', doi: '10.1234/example', title: 'Synthetic spinel paper',
    sources: [{ path: 'data/paper/body.pdf', kind: 'body' }, { path: 'data/paper/si.pdf', kind: 'si' }] };
  const documents = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers['X-API-Key'], config.apiKey);
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === '/api/v1/knowledge-bases/pilot/knowledge/file') {
      const metadata = JSON.parse(init.body.get('metadata'));
      const id = metadata.spina_kind;
      assert.equal(init.body.get('file').type, 'application/pdf');
      assert.deepEqual(JSON.parse(init.body.get('process_config')).parser_engine_rules, [{ file_types: ['pdf'], engine: 'mineru' }]);
      const existing = documents.has(id);
      if (!existing) documents.set(id, { id, metadata, knowledge_base_id: 'pilot', parse_status: 'pending' });
      return Response.json({ success: !existing, data: documents.get(id) }, { status: existing ? 409 : 200 });
    }
    if (path === '/api/v1/knowledge-search') {
      assert.deepEqual(JSON.parse(init.body), { query: 'calcination atmosphere', knowledge_base_ids: ['pilot'], match_count: 8 });
      return Response.json({ success: true, data: [
        { id: 'c1', knowledge_id: 'si', content: 'Sample A: 400 °C under N₂.', source_locators: [{ type: 'pdf', page: 2 }, { type: 'pdf', page: 0 }] },
        { id: 'c2', knowledge_id: 'body', content: 'Heat treatment is in SI.' },
      ] });
    }
    if (path === '/api/v1/knowledge/batch') {
      assert.deepEqual(parsed.searchParams.getAll('ids'), ['si', 'body']);
      return Response.json({ success: true, data: [...documents.values()] });
    }
    const id = path.split('/').at(-1);
    assert.ok(documents.has(id), path);
    return Response.json({ success: true, data: documents.get(id) });
  });

  await assert.rejects(indexLiterature(root, { ...paper, sources: [{ path: 'outside.pdf', kind: 'si' }] }, config), /只能读取/);
  const imported = await indexLiterature(root, paper, config);
  assert.deepEqual(imported.map(item => [item.kind, item.parse_status, item.reused]), [['body', 'pending', false], ['si', 'pending', false]]);
  assert.deepEqual(await literatureStatus('si', config), { knowledge_id: 'si', parse_status: 'pending' });
  assert.ok((await indexLiterature(root, paper, config)).every(item => item.reused));
  const search = () => searchLiterature(root, { query: 'calcination atmosphere' }, config);
  const first = await search();
  assert.deepEqual(first.hits.map(hit => [hit.source.kind, hit.pages]), [['si', [2]], ['body', []]]);
  assert.equal(first.hits[0].source.doi, paper.doi);
  await writeFile(join(root, 'data/paper/si.pdf'), '%PDF-1.7 changed');
  const stale = await search();
  assert.deepEqual(stale.hits.map(hit => hit.source.kind), ['body']);
  assert.equal(stale.unbound_hits, 1);
  await assert.rejects(indexLiterature(root, paper, config), /索引来源不一致/);
});

test('paper and SI scope constrain candidates before ranking, even with stale and unrelated entries', async t => {
  const base = fileURLToPath(new URL('../.runtime/tests/', import.meta.url));
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'literature-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'data/paper'), { recursive: true });
  const source = 'data/paper/si.pdf';
  const bytes = '%PDF-1.7 current SI';
  await writeFile(join(root, source), bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const makeDocument = (id, fields = {}, status = 'completed') => ({
    id, knowledge_base_id: 'pilot', parse_status: status,
    metadata: { spina_paper_id: 'NEW-0157', spina_doi: '10.1234/example', spina_title: 'Spinel paper',
      spina_kind: 'si', spina_path: source, spina_sha256: sha256, ...fields },
  });
  const valid = makeDocument('fresh-si');
  const listed = [valid, makeDocument('old-si', { spina_sha256: '0'.repeat(64) }),
    makeDocument('body', { spina_kind: 'body' }), makeDocument('other', { spina_paper_id: 'NEW-0235' }),
    makeDocument('pending', {}, 'pending')];
  let searchCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/v1/knowledge-bases/pilot/knowledge') {
      assert.equal(parsed.searchParams.get('parse_status'), 'completed');
      const entries = parsed.searchParams.get('folder_path') === 'NEW-0157' ? listed : [];
      return Response.json({ success: true, data: entries, total: entries.length });
    }
    assert.equal(parsed.pathname, '/api/v1/knowledge-bases/pilot/hybrid-search');
    searchCalls++;
    assert.deepEqual(JSON.parse(init.body), { query_text: 'Table S1', knowledge_ids: ['fresh-si'], match_count: 8 });
    return Response.json({ success: true, data: [
      { id: 'wrong', knowledge_id: 'other', content: 'Wrong paper' },
      { id: 'right', knowledge_id: 'fresh-si', content: 'Table S1', source_locators: [{ type: 'pdf', page: 2 }] },
    ] });
  });

  const result = await searchLiterature(root, { query: 'Table S1', paper_id: 'NEW-0157', source_kind: 'si' }, config);
  assert.deepEqual(result.scope, { paper_id: 'NEW-0157', source_kind: 'si', indexed_sources: 2, available_sources: 1 });
  assert.deepEqual(result.hits.map(hit => [hit.source.paper_id, hit.source.kind, hit.pages]), [['NEW-0157', 'si', [2]]]);
  assert.equal(result.unbound_hits, 1);
  const absent = await searchLiterature(root, { query: 'Table S1', paper_id: 'NEW-0999' }, config);
  assert.deepEqual(absent.scope, { paper_id: 'NEW-0999', indexed_sources: 0, available_sources: 0 });
  assert.deepEqual(absent.hits, []);
  await writeFile(join(root, source), '%PDF-1.7 changed');
  const stale = await searchLiterature(root, { query: 'Table S1', paper_id: 'NEW-0157', source_kind: 'si' }, config);
  assert.equal(stale.scope.available_sources, 0);
  assert.deepEqual(stale.hits, []);
  assert.equal(searchCalls, 1);
  await assert.rejects(searchLiterature(root, { query: 'Table S1', source_kind: 'si' }, config), /paper_id/);
});
