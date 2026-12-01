import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import type { Evidence } from '../distillation/schema.ts';
import type { RecordReference } from '../distillation/store.ts';
import { newId, nowIso } from './contracts.ts';
import { identifyDiscriminatingObservations, validateHypothesis, type DiscriminationResult } from './hypotheses.ts';
import type { InvestigationEvidence } from './investigation-evidence.ts';
import { saveInvestigation, type Finding, type Investigation } from './investigation.ts';
import type { Hypothesis, ResearchStore } from './store.ts';

const strict = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1, maxLength: 1600, pattern: '\\S' });
const anchor = Type.Object({ sample_id: text, source_id: text, page: Type.Integer({ minimum: 1 }), endpoint: text }, strict);
const alternative = Type.Object({
  statement: text, evidence: Type.Array(anchor, { minItems: 1, maxItems: 16 }),
  predicts: Type.Array(Type.Object({ observable: text, expected: text }, strict), { minItems: 1, maxItems: 8 }),
  falsifiers: Type.Array(Type.Object({ observation: text, outcome: text }, strict), { minItems: 1, maxItems: 8 }),
  assumptions: Type.Optional(Type.Array(text, { maxItems: 12 })),
  measurement_ids: Type.Optional(Type.Array(text, { maxItems: 16, uniqueItems: true })),
}, strict);
export const InvestigationHypothesesSchema = Type.Object({
  step_id: text, hypotheses: Type.Array(alternative, { minItems: 2, maxItems: 4 }),
  expected_revision: Type.Optional(Type.Integer({ minimum: 1 })),
}, strict);
export type InvestigationHypothesesInput = Static<typeof InvestigationHypothesesSchema>;
type Anchor = Static<typeof anchor>;
type BoundCitation = Evidence & { role: 'observation' | 'context' | 'conflict' };

interface BoundEvidence extends Anchor {
  citations: BoundCitation[];
  observations: { source_id: string; page: number; table: string; raw_value: string; unit: string }[];
  conflicts: Evidence[];
}
interface BoundHypothesis extends Hypothesis {
  provenance: 'model_hypothesis';
  investigation_step_id: string;
  record_ref: RecordReference;
  evidence: BoundEvidence[];
  measurement_evidence?: ConsideredMeasurement[];
}
interface ConsideredMeasurement {
  measurement_id: string; source_revision_id: string; raw_sha256: string; received_at: string; provenance: 'operator_reported';
  metric: string; unit: string; control: string; treatment: string; control_value: number; treatment_value: number;
  finding: Finding; deviations: string[]; mechanism_verdict: 'undetermined';
  original_predictions: { hypothesis_id: string; verdict: Finding['verdict'] }[];
}
export interface InvestigationHypothesisRevision {
  id: string;
  step_id: string;
  paper_id: string;
  record_ref: RecordReference;
  base_revision: number;
  created_at: string;
  provenance: 'model_hypothesis';
  hypotheses: BoundHypothesis[];
  discrimination: DiscriminationResult;
  request_key: string;
}

function sameReference(a: RecordReference, b: RecordReference) {
  return a.paper_id === b.paper_id && a.version === b.version && a.revision === b.revision && a.verified_at === b.verified_at;
}

function bindAnchor(evidence: InvestigationEvidence, request: Anchor): BoundEvidence {
  const source = evidence.sources.find(entry => entry.id === request.source_id && entry.record_digest_status !== 'unavailable');
  if (!source || !source.evidence_pages.includes(request.page)) throw new Error('此步骤未在指定来源页记录引文');
  const citations: BoundCitation[] = [], observations: BoundEvidence['observations'] = [], conflicts: Evidence[] = [];
  for (const row of evidence.observations) {
    if (row.sample_id !== request.sample_id || row.endpoint !== request.endpoint || !sameReference(row.record_ref, evidence.record_ref)) continue;
    const onPage = (item: Evidence) => item.source_id === request.source_id && item.page === request.page && Boolean(item.quote?.trim());
    const cited = row.evidence.filter(onPage).map((item): BoundCitation => ({ ...item,
      role: item.source_id === row.source_id && item.page === row.page ? 'observation' : 'context' }));
    const contradictions = (row.conflicts ?? []).filter(item => item.quote?.trim());
    cited.push(...contradictions.filter(onPage).map((item): BoundCitation => ({ ...item, role: 'conflict' })));
    if (!cited.length) continue;
    citations.push(...cited);
    observations.push({ source_id: row.source_id, page: row.page, table: row.table, raw_value: row.raw_value, unit: row.unit });
    conflicts.push(...contradictions);
  }
  if (!citations.length) throw new Error('该样品、来源、页码与指标无法共同定位到此步骤的观察或冲突引文');
  return { ...request, citations, observations, conflicts };
}

const clean = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();

function normalizeProposal(input: Static<typeof alternative>) {
  return {
    statement: clean(input.statement), assumptions: (input.assumptions ?? []).map(clean),
    evidence: input.evidence.map(item => ({ sample_id: item.sample_id.trim(), source_id: item.source_id.trim(), page: item.page, endpoint: item.endpoint.trim() })),
    predicts: input.predicts.map(item => ({ observable: clean(item.observable), expected: clean(item.expected) })),
    falsifiers: input.falsifiers.map(item => ({ observation: clean(item.observation), outcome: clean(item.outcome) })),
    measurement_ids: (input.measurement_ids ?? []).map(id => id.trim()),
  };
}

function linkMeasurement(state: Investigation, stepId: string, id: string): ConsideredMeasurement {
  const measurement = state.measurements.find(item => item.id === id);
  const result = measurement?.result, assessment = result?.hypothesis_assessment;
  if (!result || !assessment?.revision_id || assessment.step_id !== stepId || assessment.raw_sha256 !== result.sha256 ||
    !state.hypothesis_revisions?.some(r => r.step_id === stepId && r.id === assessment.revision_id)) {
    throw new Error('实测必须已经回填，并在测量前绑定本课题、同一论文步骤的竞争假设修订');
  }
  const { metric, unit, control, treatment, control_value, treatment_value } = result.input;
  return { measurement_id: id, source_revision_id: assessment.revision_id, raw_sha256: result.sha256, received_at: result.received_at,
    provenance: result.provenance, metric, unit, control, treatment, control_value, treatment_value,
    finding: result.finding, deviations: (result.deviations ?? []).map(d => d.field), mechanism_verdict: assessment.mechanism_verdict,
    original_predictions: assessment.hypotheses.map(h => ({hypothesis_id: h.hypothesis_id, verdict: h.prediction_verdict})) };
}

/** A replay of the same set for the same frozen step never creates a revision, including after later amendments. */
export function reviseInvestigationHypotheses(store: ResearchStore, investigationId: string, input: InvestigationHypothesesInput): Investigation {
  if (!Check(InvestigationHypothesesSchema, input)) throw new Error('需要步骤编号及 2–4 个假设，每个假设须有完整的证据锚点、预测和可反驳条件');
  const proposals = input.hypotheses.map(normalizeProposal);
  if (new Set(proposals.map(item => item.statement)).size !== proposals.length) throw new Error('竞争假设需给出不同的陈述');
  const sorted = (values: unknown[]) => values.map(value => JSON.stringify(value)).sort();
  const canonical = sorted(proposals.map(item => ({
    statement: item.statement, assumptions: sorted(item.assumptions), evidence: sorted(item.evidence),
    predicts: sorted(item.predicts), falsifiers: sorted(item.falsifiers),
    ...(item.measurement_ids.length ? { measurement_ids: sorted(item.measurement_ids) } : {}),
  })));
  const requestKey = createHash('sha256').update(JSON.stringify([input.step_id.trim(), canonical])).digest('hex');
  return store.transaction(() => {
    const state = store.getInvestigation(investigationId);
    const step = state.steps.find(item => item.id === input.step_id.trim());
    if (!step?.result) throw new Error('需要当前课题中已完成原文取证的步骤');
    if (state.hypothesis_revisions?.some(prior => prior.request_key === requestKey)) return state;
    if (input.expected_revision !== undefined && input.expected_revision !== state.revision) throw new Error('课题修订已更新，请先读取当前证据与修订历史');
    const evidence = step.result.evidence;
    if (evidence.paper_id !== step.target.ref.paper_id || !sameReference(evidence.record_ref, step.target.ref)) throw new Error('步骤证据与冻结的论文修订不一致');
    const hypotheses: BoundHypothesis[] = proposals.map(item => {
      const anchors = item.evidence.map(reference => bindAnchor(evidence, reference));
      const measurements = [...new Set(item.measurement_ids)].map(measurementId => linkMeasurement(state, step.id, measurementId));
      const explains = new Set<string>(), support = new Set<string>(), counter = new Set<string>();
      for (const item of anchors) {
        for (const row of item.observations) explains.add([item.sample_id, item.endpoint, row.raw_value, row.unit, row.source_id, 'p.' + row.page, row.table].join(' '));
        for (const q of item.citations) if (q.role !== 'conflict') support.add([evidence.paper_id, item.sample_id, item.endpoint, q.source_id, 'p.' + q.page, q.location].filter(Boolean).join(' '));
        for (const q of item.conflicts) counter.add(['来源数值冲突', evidence.paper_id, item.sample_id, item.endpoint, q.source_id, 'p.' + q.page, q.quote].join(' '));
      }
      return { ...validateHypothesis({ ...item, task_id: state.id, explains: [...explains], support: [...support], counter: [...counter] }),
        provenance: 'model_hypothesis', investigation_step_id: step.id, record_ref: evidence.record_ref, evidence: anchors,
        ...(measurements.length ? { measurement_evidence: measurements } : {}) };
    });
    const revision: InvestigationHypothesisRevision = {
      id: newId('hyprev'), step_id: step.id, paper_id: evidence.paper_id, record_ref: evidence.record_ref,
      created_at: nowIso(), base_revision: state.revision, request_key: requestKey, provenance: 'model_hypothesis',
      hypotheses, discrimination: identifyDiscriminatingObservations(hypotheses),
    };
    for (const hypothesis of hypotheses) store.addHypothesis(hypothesis);
    state.hypothesis_revisions = [...(state.hypothesis_revisions ?? []), revision];
    return saveInvestigation(store, state);
  });
}
