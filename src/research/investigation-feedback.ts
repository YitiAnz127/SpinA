import { categoricalOutcome, observableKey } from './hypotheses.ts';
import type { Direction, Finding, Investigation, MeasurementInput, MeasurementPlan } from './investigation.ts';
import type { Hypothesis, ResearchStore } from './store.ts';
import type { RecordReference } from '../distillation/store.ts';

interface BoundOutcome {
  direction: Direction | null;
  binding: 'registered_pair' | 'named_control' | 'named_treatment' | 'different_metric' | 'unresolved' | 'different_sample';
}
interface FrozenHypothesis {
  hypothesis_id: string;
  statement: string;
  assumptions: string[];
  predicts: (Hypothesis['predicts'][number] & BoundOutcome)[];
  falsifiers: (Hypothesis['falsifiers'][number] & BoundOutcome)[];
}
export interface FrozenHypothesisTest {
  revision_id: string | null;
  step_id: string | null;
  record_ref: RecordReference | null;
  selected_hypothesis_id: string;
  hypotheses: FrozenHypothesis[];
}
interface HypothesisOutcome {
  hypothesis_id: string;
  statement: string;
  expected_direction: Direction | null;
  prediction_verdict: Finding['verdict'];
  reason: string;
  falsifiers: (FrozenHypothesis['falsifiers'][number] & { status: 'observed' | 'not_observed' | 'undetermined' })[];
}
export interface HypothesisAssessment {
  provenance: 'derived_analysis';
  revision_id: string | null;
  step_id: string | null;
  selected_hypothesis_id: string;
  measurement_id: string;
  raw_sha256: string;
  actual_direction: Direction | null;
  mechanism_verdict: 'undetermined';
  hypotheses: HypothesisOutcome[];
  contrasts: { a: string; b: string; status: 'one_matches' | 'neither_matches' | 'undetermined'; matching_ids: string[] }[];
  limitations: string[];
}
export interface MeasurementDeviation { field: string; planned: string; observed: string }

const metricKey = (value: string) => observableKey(value).replace(/\beta\s*(?=\d)/gi, 'η');
const label = (value: string) => value.normalize('NFKC').trim();

function bindOutcome(plan: MeasurementPlan, observable: string, value: string): BoundOutcome {
  if (metricKey(observable) !== metricKey(plan.metric)) return { direction: null, binding: 'different_metric' };
  const outcome = categoricalOutcome(value);
  if (!outcome || outcome.axis !== 'change') return { direction: null, binding: 'unresolved' };
  let binding: BoundOutcome['binding'] = 'registered_pair';
  if (outcome.scope) {
    if (label(outcome.scope) === label(plan.prediction.control)) binding = 'named_control';
    else if (label(outcome.scope) === label(plan.prediction.treatment)) binding = 'named_treatment';
    else return { direction: null, binding: 'different_sample' };
  }
  const direction = outcome.outcome === 'flat' ? 'within_tolerance' : (outcome.outcome === 'up') !== (binding === 'named_control') ? 'increase' : 'decrease';
  return { direction, binding };
}

/** Freeze the parent revision and the interpretation of the planned contrast before any readings arrive. */
export function freezeHypothesisTest(store: ResearchStore, state: Investigation, plan: MeasurementPlan): FrozenHypothesisTest | undefined {
  const selected = plan.hypothesis_id;
  if (!selected) return undefined;
  const revision = state.hypothesis_revisions?.find(item => item.hypotheses.some(h => h.hypothesis_id === selected));
  const hypotheses = revision?.hypotheses ?? store.listHypotheses(state.id).filter(h => h.hypothesis_id === selected);
  if (!hypotheses.length) throw new Error('待检验假设不属于本课题');
  return {
    revision_id: revision?.id ?? null, step_id: revision?.step_id ?? null, record_ref: revision?.record_ref ?? null,
    selected_hypothesis_id: selected, hypotheses: hypotheses.map(h => ({
      hypothesis_id: h.hypothesis_id, statement: h.statement, assumptions: [...h.assumptions],
      predicts: h.predicts.map(p => ({ ...p, ...bindOutcome(plan, p.observable, p.expected) })),
      falsifiers: h.falsifiers.map(f => ({ ...f, ...bindOutcome(plan, f.observation, f.outcome) })),
    })),
  };
}

/** Use the reported decimal values for an inclusive tolerance boundary, including scientific notation. */
export function readContrast(control: number, treatment: number, tolerance: number): { delta: number; direction: Direction } | null {
  const parts = [control, treatment, tolerance].map(n => {
    const [mantissa, exponent = '0'] = String(n).toLowerCase().split('e');
    const [integer, fraction = ''] = mantissa.split('.');
    return { digits: BigInt(integer + fraction), exponent: Number(exponent) - fraction.length };
  });
  const lowest = Math.min(...parts.map(p => p.exponent));
  const [a, b, bound] = parts.map(p => p.digits * 10n ** BigInt(p.exponent - lowest));
  const difference = b - a;
  const delta = Number(String(difference) + 'e' + lowest);
  if (!Number.isFinite(delta)) return null;
  return { delta, direction: difference > bound ? 'increase' : difference < -bound ? 'decrease' : 'within_tolerance' };
}

export function measurementDeviations(plan: MeasurementPlan, measurement: MeasurementInput): MeasurementDeviation[] {
  const fields = [
    ['metric', plan.metric, measurement.metric], ['unit', plan.prediction.unit, measurement.unit],
    ['control', plan.prediction.control, measurement.control], ['treatment', plan.prediction.treatment, measurement.treatment],
    ['protocol', plan.protocol, measurement.protocol], ['actual_conditions', plan.conditions, measurement.actual_conditions],
  ];
  return fields.filter(([, planned, observed]) => planned !== observed).map(([field, planned, observed]) => ({ field, planned, observed }));
}

function assessHypothesis(h: FrozenHypothesis, actual: Direction | null): HypothesisOutcome {
  const applicable = h.predicts.filter(p => p.binding !== 'different_metric');
  const directions = new Set(applicable.map(p => p.direction));
  const expected = directions.size === 1 ? applicable[0].direction : null;
  const falsifiers = h.falsifiers.map(f => ({ ...f, status: !actual || !f.direction ? 'undetermined' as const :
    f.direction === actual ? 'observed' as const : 'not_observed' as const }));
  let verdict: Finding['verdict'] = 'undetermined';
  let reason: string;
  if (!actual) reason = '测量偏离登记方案或无法取得有效差值。';
  else if (!applicable.length) reason = '原假设没有为本次测量指标登记预测。';
  else if (!expected) reason = '原预测未唯一指定这对样品可计算的变化方向。';
  else if (h.falsifiers.some(f => f.direction === expected)) reason = '同一观测同时被原假设列作预测与反驳条件，需复核解释。';
  else {
    verdict = expected === actual ? 'consistent' : 'counterevidence';
    reason = '按事前样品方向及容差，原预测为 ' + expected + '，登记读数为 ' + actual + '。';
  }
  return { hypothesis_id: h.hypothesis_id, statement: h.statement, expected_direction: expected, prediction_verdict: verdict, reason, falsifiers };
}

export function assessFrozenHypotheses(measurement: Investigation['measurements'][number], actual: Direction | null, sha256: string): HypothesisAssessment | undefined {
  if (!measurement.plan.hypothesis_id) return undefined;
  const frozen = measurement.hypothesis_test;
  const hypotheses = frozen?.hypotheses.map(h => assessHypothesis(h, actual)) ?? [];
  const contrasts: HypothesisAssessment['contrasts'] = [];
  for (const [i, a] of hypotheses.entries()) {
    for (const b of hypotheses.slice(i + 1)) {
      const matching_ids = [a, b].filter(h => h.prediction_verdict === 'consistent').map(h => h.hypothesis_id);
      const opposed = a.expected_direction !== b.expected_direction &&
        a.prediction_verdict !== 'undetermined' && b.prediction_verdict !== 'undetermined';
      contrasts.push({ a: a.hypothesis_id, b: b.hypothesis_id, matching_ids,
        status: !opposed ? 'undetermined' : matching_ids.length ? 'one_matches' : 'neither_matches' });
    }
  }
  const limitations = ['比对采用操作者录入的读数和事前容差。机制判断仍需要独立证据及对原假设前提的核实。'];
  if (!frozen) limitations.push('旧计划只保存了关联假设编号，缺少原竞争解释与测量指标的事前快照。');
  else if (!frozen.revision_id) limitations.push('这条假设单独登记，缺少已登记的竞争假设版本。');
  return { provenance: 'derived_analysis', revision_id: frozen?.revision_id ?? null, step_id: frozen?.step_id ?? null,
    selected_hypothesis_id: measurement.plan.hypothesis_id, measurement_id: measurement.id, raw_sha256: sha256,
    actual_direction: actual, mechanism_verdict: 'undetermined', hypotheses, contrasts, limitations };
}
