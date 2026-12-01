import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ResearchStore } from '../src/research/store.ts';
import { newInvestigation, saveInvestigation } from '../src/research/investigation.ts';
import { reviseInvestigationHypotheses } from '../src/research/investigation-hypotheses.ts';
import { registerInvestigationHypothesisTools } from '../src/investigation-hypothesis-tools.ts';

const ref = { paper_id: 'P1', revision: 1, version: 'verified', verified_at: '2026-01-01T00:00:00Z' };
const quote = (page, text, location) => ({ source_id: 'body', page, quote: text, location, basis: 'page_text' });
const anchor = { sample_id: 'A', source_id: 'body', page: 4, endpoint: 'η10' };
const alternatives = () => ['表面积差异', '本征活性差异'].map((statement, i) => ({
  statement, evidence: [{ ...anchor, page: i ? 6 : 4 }],
  predicts: [{ observable: 'area-normalized activity', expected: i ? 'higher' : 'no difference' }],
  falsifiers: [{ observation: 'area-normalized activity', outcome: i ? 'no difference' : 'higher' }],
}));

function fixture(t) {
  const store = ResearchStore.inMemory();
  t.after(() => store.close());
  const state = newInvestigation(store, { budget: 1, question: '活性差异来源？', metric: 'η10',
    candidates: [{ ref, samples: ['A', 'B'], doi: '10.1234/p1', reason: 'seed' }] });
  const evidence = {
    paper_id: 'P1', record_ref: ref, sample_ids: ['A', 'B'], metric: 'η10',
    sources: [{ id: 'body', path: 'paper.pdf', kind: 'body', sha256: null, pages_read: 8, evidence_pages: [2,4,6,7], record_digest_status: 'legacy_unpinned' }],
    observations: ['A', 'B'].map((sample_id, i) => ({ sample_id, source_id: 'body', metric_label: 'overpotential', endpoint: 'η10',
      page: i ? 7 : 4, table: 'Table 1', record_ref: ref, value: i ? 400 : 420, raw_value: i ? '400' : '420', unit: 'mV',
      context: {}, uncertainty: null, evidence: [quote(i ? 7 : 4, i ? 'B 400 mV' : 'A 420 mV', 'Table 1'), quote(2, 'protocol 1', 'Methods')],
      conflicts: i ? [] : [quote(6, 'A η10 was 430 mV', 'Results')] })),
    contrasts: [], gaps: [], counterevidence: [], next_actions: [],
  };
  state.steps.push({ id: 'step1', target: state.candidates[0], expected: '有对照', prediction: null, planned_at: state.created_at,
    result: { completed_at: state.created_at, evidence, finding: { verdict: 'undetermined', explanation: '来源有冲突' } } });
  return { store, state: saveInvestigation(store, state) };
}

test('persists model hypotheses, linked conflicting passages and the deterministic F5 verdict in one revision', t => {
  const { store, state } = fixture(t);
  const updated = reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses: alternatives() });
  const [revision] = updated.hypothesis_revisions;
  assert.equal(updated.revision, state.revision + 1);
  assert.equal(revision.provenance, 'model_hypothesis');
  assert.deepEqual(revision.record_ref, ref);
  assert.equal(revision.discrimination.pairs[0].verdict, 'discriminating');
  assert.equal(revision.discrimination.provenance, 'derived_analysis');
  assert.equal(revision.hypotheses[0].evidence[0].conflicts[0].quote, 'A η10 was 430 mV');
  assert.equal(revision.hypotheses[1].evidence[0].citations[0].role, 'conflict');
  assert.equal(revision.hypotheses[1].evidence[0].observations[0].raw_value, '420');
  assert.deepEqual(store.listHypotheses(state.id), revision.hypotheses);
  assert.deepEqual(store.getInvestigation(state.id).hypothesis_revisions, [revision]);
});

test('retrying an earlier set is idempotent even after a different amendment', t => {
  const { store, state } = fixture(t), initial = alternatives();
  const first = reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses: initial, expected_revision: state.revision });
  const amended = alternatives(); amended[1].assumptions = ['测量采用相同归一化'];
  const second = reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses: amended, expected_revision: first.revision });
  assert.equal(second.hypothesis_revisions.length, 2);
  const retry = reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses: initial.toReversed(), expected_revision: state.revision });
  assert.deepEqual(retry, second);
  assert.equal(store.listHypotheses(state.id).length, 4);
  amended[1].assumptions = ['新假定'];
  assert.throws(() => reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses: amended, expected_revision: state.revision }), /修订|更新/);
});

test('rejects borrowed sample pages, unmeasured endpoints, unsupported IDs and missing falsifiers', t => {
  const { store, state } = fixture(t);
  for (const badAnchor of [{ sample_id: 'B', page: 6 }, { source_id: 'SI' }, { page: 5 }, { endpoint: 'η1' }]) {
    const hypotheses = alternatives(); hypotheses[1].evidence = [{ ...anchor, ...badAnchor }];
    assert.throws(() => reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses }), /证据|引文/);
  }
  const fabricated = alternatives(); fabricated[0].hypothesis_id = 'invented';
  for (const hypotheses of [[alternatives()[0]], fabricated, alternatives().map(h => ({ ...h, falsifiers: [] }))]) {
    assert.throws(() => reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses }));
  }
  assert.throws(() => reviseInvestigationHypotheses(store, state.id, { step_id: 'other', hypotheses: alternatives() }));
  assert.equal(store.getInvestigation(state.id).revision, state.revision);
  assert.equal(store.listHypotheses(state.id).length, 0);
});

test('a failed compare-and-swap rolls back all F5 rows and the campaign history', t => {
  const { store, state } = fixture(t);
  store.updateInvestigation = () => { throw new Error('simulated lost revision'); };
  assert.throws(() => reviseInvestigationHypotheses(store, state.id, { step_id: 'step1', hypotheses: alternatives() }), /lost revision/);
  assert.equal(store.listHypotheses(state.id).length, 0);
  assert.equal(store.getInvestigation(state.id).revision, state.revision);
});

test('the registered model tool revises an existing investigation across database opens', async t => {
  const definitions = [];
  registerInvestigationHypothesisTools({ registerTool: tool => definitions.push(tool) });
  assert.equal(definitions[0].name, 'revise_research_hypotheses');
  assert.equal(definitions[0].parameters.properties.hypotheses.maxItems, 4);
  assert.equal(definitions[0].parameters.properties.hypotheses.items.properties.evidence.items.additionalProperties, false);
  const root = await mkdtemp(join(tmpdir(), 'spina-hypothesis-tool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { state } = fixture(t), disk = await ResearchStore.open(root);
  try { disk.createInvestigation(state); } finally { disk.close(); }
  const result = await definitions[0].execute('test', { id: state.id, step_id: 'step1', hypotheses: alternatives() }, undefined, undefined, { cwd: root });
  assert.equal(JSON.parse(result.content[0].text).hypothesis_revisions[0].discrimination.pairs[0].verdict, 'discriminating');
  const reader = await ResearchStore.openExisting(root);
  try { assert.deepEqual(reader.getInvestigation(state.id), result.details); } finally { reader.close(); }
});
