import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopResearch } from '../resources/src/desktop-research.mjs';
import { createDesktopTools } from '../resources/src/desktop-tools.mjs';
import { createResearchWorkspace } from '../resources/src/desktop-workspace.mjs';
import { readWorkspaceResearch } from '../src/research/workspace-store.ts';
import { ExperimentStore } from '../src/distillation/store.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';

const credentials = { apiKey: 'mock', model: 'mock' };
const question = 'NiFe2O4 尖晶石样品退火温度和时间是多少？';
const answer = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name, args) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id: name });
const address = { paper_id: 'NEW-0157', source_id: 'src_1', page: 1 };
const quote = 'annealed at 900 °C for 4 h';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'spina-desktop-knowledge-'));
  const old = process.env.SPINA_KNOWLEDGE_PAGES;
  delete process.env.SPINA_KNOWLEDGE_PAGES;
  let api;
  t.after(async () => {
    api?.close();
    if (old !== undefined) process.env.SPINA_KNOWLEDGE_PAGES = old;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'data/demo'), { recursive: true });
  await writeFile(join(root, 'data/demo/spina.sqlite'), 'not a work library');
  if (!options.missing) {
    const record = makeRecord({ paperId: address.paper_id, samples: [makeSample({ id: 'sample1', name: 'NiFe2O4' })] });
    record.paper.title = 'Annealing of spinel NiFe2O4';
    const store = await ExperimentStore.open(root);
    try { store.publish(record, store.getPaperState(record.paper.paper_id)); } finally { store.close(); }
    const digest = createHash('sha256').update(await readFile(join(root, 'data/distillation/spina.sqlite'))).digest('hex');
    const page = { ...address, source_kind: 'body', path: record.sources[0].path, sha256: 'a'.repeat(64),
      title: record.paper.title, doi: record.paper.doi, text: `NiFe2O4 was ${quote}.` };
    await mkdir(join(root, 'data/literature'), { recursive: true });
    await writeFile(join(root, 'data/literature/working-knowledge-pages.jsonl'), [
      { format: 'spina-knowledge-pages-v1', database_sha256: options.stale ? 'b'.repeat(64) : digest }, page,
    ].map(row => JSON.stringify(row)).join('\n'));
  }
  const requests = [], next = [];
  api = await createDesktopResearch({
    projectRoot: root, database: 'data/demo/spina.sqlite', readAttachment: options.readAttachment, executeKnowledge: options.executeKnowledge,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') return Response.json({ models: [{ visibility: 'list', slug: 'mock-plan' }] });
      const body = JSON.parse(init.body);
      requests.push(body);
      const step = next.shift();
      const item = typeof step === 'function' ? step(body) : step;
      return Response.json({ status: 'completed', output: [item] });
    },
  });
  return { api, requests, next, root };
}

test('desktop reader detects external publications without overwriting older evidence links', async t => {
  const { api, root } = await fixture(t);
  assert.equal((await api.query('/api/summary')).papers, 1);
  const store = await ExperimentStore.open(root);
  const record = makeRecord({paperId:'NEW-0200',samples:[makeSample({id:'s2'})]});
  record.paper.doi = '10.1234/another-paper';
  try { store.publish(record,store.getPaperState('NEW-0200')); } finally { store.close(); }
  assert.deepEqual(await api.query('/api/summary'), {papers:2,samples:2,librarySource:'work'});
  await assert.rejects(api.query('/api/paper', new URLSearchParams({
    id:'NEW-0200',version:'verified',revision:'2',verifiedAt:record.verified_at,
  })), /记录已更新/);
});

test('background search binds results to the reader, never to unrelated chats', async t => {
  const {root} = await fixture(t);
  const tools = createDesktopTools({projectRoot:root});
  try {
    const r = await tools.run({name:'discover_knowledge_evidence',args:{query:question}});
    const args = {packet_id:r.packet_id,evidence_ids:[r.hits[0].evidence_id]};
    const name = 'trace_knowledge_evidence';
    assert.equal((await tools.run({name,args})).traces[0].paper.paper_id,address.paper_id);
    await assert.rejects(tools.execute(name,args,'different-chat'), /其他会话/);
    await assert.rejects(tools.run({name:'distill_paper',args:{paper_id:'NEW-0157'}}), /不支持/);
    await assert.rejects(tools.run({name:'read_paper_pages',args:{path:'.env'}}), /论文编号/);
    assert.equal((await tools.run({name:'read_knowledge_page',args:address})).text.includes(quote),true);
    assert.equal((await tools.run({name:'search_route_constraints',args:{max_temperature:950}})).total,1);
  } finally { await tools.close(); }
});

test('research tasks use the original project store and reject a seed from a different source', async t => {
  const old = process.env.SPINA_RESEARCH_DB;
  delete process.env.SPINA_RESEARCH_DB;
  t.after(() => { if (old !== undefined) process.env.SPINA_RESEARCH_DB = old; });
  const {root} = await fixture(t);
  const tasks = createResearchWorkspace(root);
  try {
    const input = {action:'start', question, paperId:address.paper_id, metric:'OER eta10',budget:1};
    await assert.rejects(tasks.research({...input,librarySource:'demo'}),/其他知识库/);
    assert.equal((await tasks.research({action:'list'})).total,0);
    const {study} = await tasks.research({...input,librarySource:'work'});
    const db = await readWorkspaceResearch(root);
    try {
      assert.equal(db.getInvestigation(study.id).database,'data/distillation/spina.sqlite');
      assert.equal((await tasks.research({action:'list'})).studies[0].id,study.id);
      const report = await tasks.research({action:'export',id:study.id});
      assert.equal(report.name,'SpinA-'+study.id+'.md');
      assert.ok(report.markdown.replaceAll('\\_', '_').includes(study.id));
    } finally { db.close(); }
  } finally { await tasks.close(); }
});

test('desktop selects work only and cleanly rejects old sources or a missing database', async t => {
  const { api } = await fixture(t);
  assert.deepEqual(await api.query('/api/summary'), { papers: 1, samples: 1, librarySource: 'work' });
  for (const librarySource of ['demo', 'custom']) {
    await assert.rejects(api.query('/api/library', new URLSearchParams({ librarySource })), /其他文献库/);
  }
  const missing = await fixture(t, { missing: true });
  await assert.rejects(missing.api.query('/api/summary'), /找不到项目工作库/);
  await assert.rejects(missing.api.chat({ question }, credentials), /找不到项目工作库/);
  assert.equal(missing.requests.length, 0);
});

test('desktop auto-discovery reaches trace, page, quote and answer checks, with paths hidden and references pinned', async t => {
  const { api, requests, next } = await fixture(t);
  next.push(body => {
    const packet = JSON.parse(body.input.at(-1).content.split('\n').at(-1));
    const hit = packet.hits.find(h => h.sample_id === 'sample1');
    return call('trace_knowledge_evidence', { packet_id: packet.packet_id, evidence_ids: [hit.evidence_id] });
  }, call('read_knowledge_page', address), call('check_knowledge_quote', { ...address, quote, quantities: ['240 min'] }),
  answer('样品退火 4 h [NEW-0157|src_1|p1]。'));
  const result = await api.chat({ conversationId: 'one', question }, credentials);
  assert.equal(result.failed, false, result.text);
  assert.deepEqual(result.trace.map(step => step.tool), ['discover_knowledge_evidence', 'trace_knowledge_evidence',
    'read_knowledge_page', 'check_knowledge_quote', 'audit_knowledge_answer']);
  assert.ok(result.trace.every(step => step.status === 'ok'), JSON.stringify(result.trace));
  assert.match(result.trace[1].summary, /页内已定位.*原件缺失/);
  assert.match(result.trace[3].summary, /数值匹配 1\/1/);
  assert.equal(result.citationWarning, undefined);
  const ref = result.hits.find(h => h.sampleId === 'sample1');
  assert.ok(ref.packetId && ref.evidenceId && ref.verifiedAt);
  assert.equal(ref.id, address.paper_id);
  assert.equal(ref.librarySource, 'work');
  assert.equal(ref.revision, 1);
  assert.equal(ref.page, 1);
  assert.equal(ref.sourceId, address.source_id);
  assert.equal(result.hits.filter(hit => hit.packetId === ref.packetId && hit.evidenceId === ref.evidenceId).length, 1);
  const page = result.hits.find(hit => !hit.packetId && hit.quote?.startsWith('NiFe2O4 was'));
  assert.ok(page && page.sampleId === undefined && page.verifiedAt === ref.verifiedAt);
  assert.doesNotMatch(JSON.stringify(requests), /fixture\.pdf|source_path|spina-desktop-knowledge-/);
  assert.ok(requests[0].tools.some(tool => tool.name === 'check_knowledge_quote'));
  const history = [{ role: 'user', content: question }, { role: 'assistant', content: result.text, references: result.hits }];
  const followUp = { question: '那原文在哪一页？', history };
  const expand = call('trace_knowledge_evidence', { packet_id: ref.packetId, evidence_ids: [ref.evidenceId] });
  next.push(expand, answer('处理 12 h [NEW-0157|src_1|p1]。'));
  const second = await api.chat({ ...followUp, conversationId: 'one' }, credentials);
  assert.equal(second.trace[0].tool, 'trace_knowledge_evidence');
  assert.equal(second.trace[0].status, 'ok');
  assert.ok(requests[4].input[1].content.includes(ref.packetId));
  assert.match(second.citationWarning, /未找到该数值.*12 h/);
  next.push(expand, answer('需要重新检索。'));
  const isolated = await api.chat({ ...followUp, conversationId: 'other' }, credentials);
  assert.match(isolated.trace[0].summary, /其他会话/);
});

test('original pinned field and preparation tools retain evidence in the desktop audit', async t => {
  const { api, next } = await fixture(t);
  const paper = await api.query('/api/paper', new URLSearchParams({ id: address.paper_id }));
  const pinned = { paper: paper.id, version: paper.version, verifiedAt: paper.verifiedAt, revision: paper.revision,
    librarySource: 'work', sample: 'sample1' };
  const field = 'samples.sample1.steps.ST1.conditions.temperature';
  for (const [name, args] of [['field_evidence', { ...pinned, field }], ['sample_preparation', pinned]]) {
    next.push(call(name, args), answer('退火 900 °C [NEW-0157|src_1|p1]。'));
    const result = await api.chat({ question: '查 NEW-0157 退火温度' }, credentials);
    assert.equal(result.trace[0].status, 'ok', JSON.stringify(result.trace));
    assert.match(result.trace[1].summary, /已比对 1 个页码/);
    assert.equal(result.citationWarning, undefined);
  }
});

test('manual lookup with a stale page snapshot retains work quotes and discloses the fallback', async t => {
  const { api, next, requests } = await fixture(t, { stale: true });
  next.push(call('discover_knowledge_evidence', { query: question, paper_id: address.paper_id, limit: 2 }),
    answer('见 [NEW-0157|src_1|p9]。'));
  const result = await api.chat({ question: '请查 NEW-0157 的温度。' }, credentials);
  assert.equal(requests[0].tool_choice, 'required');
  assert.equal(result.trace[0].status, 'ok', JSON.stringify(result.trace));
  assert.match(result.trace[0].summary, /快照/);
  assert.ok(result.hits.some(h => h.sampleId === 'sample1'));
  assert.match(result.citationWarning, /未读到该页/);
  assert.doesNotMatch(JSON.stringify(requests), /fixture\.pdf|source_path/);
});

test('ordinary plan turns and explicit attachments do not invoke automatic corpus search', async t => {
  const id = 'a'.repeat(64);
  const { api, next, requests } = await fixture(t, {
    readAttachment: async () => ({ total: 1, matches: [{ text: 'selected attachment', page: 1 }] }),
  });
  next.push(answer('你好！'));
  const greeting = await api.chat({ question: '你好' }, { authMode: 'chatgpt', accessToken: 'mock' });
  assert.equal(greeting.text, '你好！');
  assert.equal(greeting.model, 'mock-plan');
  assert.deepEqual(greeting.trace, []);
  assert.ok(requests[0].input[0].tools.some(tool => tool.name === 'discover_knowledge_evidence'));
  next.push(call('search_attachment', { id, page: 1 }), answer('仅阅读附件。'));
  const pdf = await api.chat({ question, attachments: [{ id, name: 'selected.pdf' }] }, credentials);
  assert.deepEqual(pdf.trace.map(step => step.tool), ['search_attachment']);
  assert.deepEqual(pdf.attachments[0].pages, [1]);
  assert.equal(requests[1].tool_choice.name, 'search_attachment');
  assert.doesNotMatch(requests[1].input.at(-1).content, /候选资料/);
});

test('stopping an external knowledge lookup cancels its signal before any inference', async t => {
  let started;
  const first = new Promise(resolve => { started = resolve; });
  const { api, requests } = await fixture(t, {
    executeKnowledge: (name, _args, session, signal) => new Promise((_, reject) => {
      started({ name, session });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const pending = api.chat({ question, conversationId: 'scope', requestId: 'cancel' }, credentials);
  assert.deepEqual(await first, { name: 'discover_knowledge_evidence', session: 'scope' });
  assert.equal(api.cancelChat('cancel'), true);
  await assert.rejects(pending, /已停止回答/);
  assert.equal(requests.length, 0);
});
