import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import type { RecordReference } from '../distillation/store.ts';
import { newId, nowIso } from './contracts.ts';
import type { InvestigationEvidence } from './investigation-evidence.ts';
import type { discoverResearchLiterature } from './literature-discovery.ts';
import type { ResearchStore } from './store.ts';
import { matchesStudyFactor, synthesizeInvestigation } from './study-synthesis.ts';
import { assessFrozenHypotheses, freezeHypothesisTest, measurementDeviations, readContrast,
  type FrozenHypothesisTest, type HypothesisAssessment, type MeasurementDeviation } from './investigation-feedback.ts';

export type Direction = 'increase' | 'decrease' | 'within_tolerance';
export interface Prediction {
  control: string;
  treatment: string;
  direction: Direction;
  tolerance: number;
  unit: string;
}
export interface PaperTarget {
  ref: RecordReference;
  samples: string[];
  doi: string;
  reason: string;
  controlled_pair?: boolean;
  requested?: boolean;
  attempt?: number;
  factor_varies?: boolean;
  synthesis_samples?: Record<string, { material: string; specimen_state: string; factor_stage?: string }>;
  indexed_pages?: { source: string; sha256: string; pages: number[] };
}
export interface Finding {
  verdict: 'consistent' | 'counterevidence' | 'undetermined';
  explanation: string;
  delta?: number;
}
interface Step {
  id: string;
  target: PaperTarget;
  expected: string;
  prediction: Prediction | null;
  planned_at: string;
  source_error?: { at: string; reason: string };
  read_failures?: { count: number; last_at: string; last_error: string };
  result?: { completed_at: string; evidence: InvestigationEvidence; finding: Finding };
}
export interface MeasurementPlan {
  metric: string;
  protocol: string;
  conditions: string;
  prediction: Prediction;
  hypothesis_id?: string;
  request_id?: string;
}
export interface MeasurementInput {
  control: string;
  treatment: string;
  metric: string;
  unit: string;
  protocol: string;
  actual_conditions: string;
  control_value: number;
  treatment_value: number;
  raw_file: string;
}
export interface Investigation {
  id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  question: string;
  metric: string;
  budget: number;
  formula?: string;
  factor?: string;
  min_studies?: number;
  database?: string;
  discovery?: { query: string; last_error?: string; result?: Awaited<ReturnType<typeof discoverResearchLiterature>> };
  warnings: string[];
  prediction_ref?: RecordReference;
  candidates: PaperTarget[];
  prediction: Prediction | null;
  status: 'ready' | 'running' | 'review_ready' | 'awaiting_evidence' | 'budget_reached' | 'awaiting_measurement';
  stop_reason: string;
  steps: Step[];
  measurements: {
    id: string; planned_at: string; plan: MeasurementPlan;
    hypothesis_test?: FrozenHypothesisTest;
    result?: {
      provenance: 'operator_reported'; received_at: string; input: MeasurementInput; sha256: string; finding: Finding;
      raw_bytes?: number; deviations?: MeasurementDeviation[]; same_attachment_measurement_ids?: string[];
      hypothesis_assessment?: HypothesisAssessment;
    };
  }[];
  hypothesis_revisions?: import('./investigation-hypotheses.ts').InvestigationHypothesisRevision[];
}

export function checkBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('论文预算或本次执行步数必须为正整数');
  return value;
}

export function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`请提供${label}`);
  return value.trim();
}

export function checkPrediction(input: Prediction): Prediction {
  if (!input || !['increase', 'decrease', 'within_tolerance'].includes(input.direction)) throw new Error('预测方向应为 increase、decrease 或 within_tolerance');
  const control = requiredText(input.control, '对照样品'), treatment = requiredText(input.treatment, '处理样品');
  if (control === treatment) throw new Error('预测需要两个不同样品');
  if (!Number.isFinite(input.tolerance) || input.tolerance < 0) throw new Error('请提供非负有限的事前容差');
  return { control, treatment, unit: requiredText(input.unit, '预测单位'), direction: input.direction, tolerance: input.tolerance };
}

export function newInvestigation(store: ResearchStore, input: {
  question: string; metric: string; budget: number; candidates: PaperTarget[]; prediction?: Prediction; formula?: string;
  warnings?: string[]; database?: string; discovery_query?: string; factor?: string; min_studies?: number;
}): Investigation {
  const prediction = input.prediction ? checkPrediction(input.prediction) : null;
  const seed = input.candidates[0];
  const query = input.discovery_query === undefined ? undefined : requiredText(input.discovery_query, '公开题录检索词');
  const factor = input.factor === undefined ? undefined : requiredText(input.factor, '需要核对的制备变量');
  const minStudies = input.min_studies ?? 1;
  if (!Number.isSafeInteger(minStudies) || minStudies < 1) throw new Error('最低研究来源数必须为正整数');
  if (query && query.length > 500) throw new Error('公开检索词最多 500 个字符');
  if (!seed && !query) throw new Error('找不到符合范围的已入库样品，请提供论文、调整组成或指定公开检索词');
  if (prediction && (!seed || ![prediction.control, prediction.treatment].every(id => seed.samples.includes(id)))) {
    throw new Error('预测的两个样品必须属于第一篇论文并在本次选定样品中');
  }
  const at = nowIso();
  const state: Investigation = {
    id: newId('inv'), revision: 1, created_at: at, updated_at: at,
    question: requiredText(input.question, '课题问题'), metric: requiredText(input.metric, '结果指标'),
    budget: checkBudget(input.budget), candidates: input.candidates, prediction, prediction_ref: prediction ? seed?.ref : undefined,
    formula: input.formula, factor, min_studies: minStudies,
    database: input.database, warnings: input.warnings ?? [], discovery: query ? { query } : undefined,
    status: 'ready', stop_reason: '', steps: [], measurements: [],
  };
  store.createInvestigation(state);
  return state;
}

export function saveInvestigation(store: ResearchStore, state: Investigation): Investigation {
  const next = { ...state, revision: state.revision + 1, updated_at: nowIso() };
  store.updateInvestigation(next, state.revision);
  return next;
}

export function pendingPaperTargets(state: Investigation): PaperTarget[] {
  const visitKey = (target: PaperTarget) => JSON.stringify([target.ref.paper_id, target.attempt ?? 1]);
  const visited = new Set(state.steps.map(step => visitKey(step.target)));
  return state.candidates.filter(target => !visited.has(visitKey(target)));
}

function numericalFinding(delta: number, prediction: Prediction, actual?: Direction): Finding {
  if (!Number.isFinite(delta)) return { verdict: 'undetermined', explanation: '报告差值超出可表示的有限范围，无法检验事前方向。' };
  const threshold = prediction.tolerance;
  const direction = actual ?? (delta > threshold ? 'increase' : delta < -threshold ? 'decrease' : 'within_tolerance');
  const fits = direction === prediction.direction;
  return { verdict: fits ? 'consistent' : 'counterevidence', delta,
    explanation: `处理样品减对照样品为 ${delta} ${prediction.unit}，事前方向 ${prediction.direction}、容差 ${threshold} ${prediction.unit}。此判读针对记录值；统计显著性须另有重复与误差依据。` };
}

export function assessPaperEvidence(evidence: InvestigationEvidence, prediction: Prediction | null, factor?: string): Finding {
  if (!prediction) {
    const pairs = evidence.contrasts.filter(pair => pair.comparable && pair.delta !== null && (!factor ||
      pair.assessment.status === 'single_variable_contrast' && pair.varied.length === 1 && matchesStudyFactor(factor, pair.varied[0])));
    if (factor) return pairs.length
      ? { verdict: 'consistent', explanation: `找到 ${pairs.length} 项只改变已登记变量「${factor}」且协议可比的论文内对照。` }
      : { verdict: 'undetermined', explanation: `本次缺少只改变「${factor}」且协议可比的数值对照。` };
    return pairs.length
      ? { verdict: 'consistent', explanation: `找到 ${pairs.length} 项可比的样品指标对照；本轮事前预期是能找到对照。各对照的混杂与缺失条件见记录。` }
      : { verdict: 'undetermined', explanation: '此次取证未得到协议可比的数值对照。' };
  }
  const matches = evidence.contrasts.filter(pair => pair.comparable && typeof pair.delta === 'number' && pair.unit === prediction.unit &&
    ((pair.control === prediction.control && pair.treatment === prediction.treatment) ||
     (pair.control === prediction.treatment && pair.treatment === prediction.control)));
  if (matches.length !== 1) return { verdict: 'undetermined', explanation: '需要唯一匹配的样品对、具体指标、协议和单位。' };
  const pair = matches[0];
  const delta = pair.control === prediction.control ? pair.delta! : -pair.delta!;
  if (factor && (pair.varied.length !== 1 || !matchesStudyFactor(factor, pair.varied[0]))) {
    return { verdict: 'undetermined', delta, explanation: `报告值差 ${delta} ${pair.unit}。设计未将差异限定到课题指定变量「${factor}」。` };
  }
  if (pair.confounded || pair.assessment.status !== 'single_variable_contrast') {
    return { verdict: 'undetermined', delta, explanation: `报告值差 ${delta} ${pair.unit}。对照设计尚不能单独归因：${pair.assessment.explanation}` };
  }
  return numericalFinding(delta, prediction);
}

export function planMeasurement(store: ResearchStore, id: string, plan: MeasurementPlan): Investigation {
  const locked: MeasurementPlan = { metric: requiredText(plan.metric, '实测指标'), prediction: checkPrediction(plan.prediction),
    protocol: requiredText(plan.protocol, '测量协议'), conditions: requiredText(plan.conditions, '建议实验条件') };
  if (plan.hypothesis_id !== undefined) locked.hypothesis_id = requiredText(plan.hypothesis_id, '待检验假设编号');
  if (plan.request_id !== undefined) locked.request_id = requiredText(plan.request_id, '测量计划请求编号');
  const content = (p: MeasurementPlan) => JSON.stringify([p.metric, p.protocol, p.conditions, p.hypothesis_id ?? null,
    p.prediction.control, p.prediction.treatment, p.prediction.unit, p.prediction.direction, p.prediction.tolerance]);
  return store.transaction(() => {
    const state = store.getInvestigation(id);
    const pending = state.measurements.find(step => !step.result);
    const previous = locked.request_id ? state.measurements.find(step => step.plan.request_id === locked.request_id) : pending;
    if (previous && content(previous.plan) === content(locked)) return state;
    if (previous && locked.request_id) throw new Error('相同测量计划请求编号已用于另一份计划');
    if (pending || state.steps.some(step => !step.result && !step.source_error)) throw new Error('课题已有待完成的动作');
    const hypothesis_test = freezeHypothesisTest(store, state, locked);
    state.measurements.push({ id: newId('measure'), planned_at: nowIso(), plan: locked, ...(hypothesis_test ? { hypothesis_test } : {}) });
    state.status = 'awaiting_measurement';
    state.stop_reason = '等待研究者提交本轮实际条件、读数和原始文件。';
    return saveInvestigation(store, state);
  });
}

async function fingerprintMeasurement(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await open(path, 'r');
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || !before.size) throw new Error('实测原件须为非空普通文件');
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) { hash.update(chunk); size += chunk.length; }
    const after = await stat(path, { bigint: true });
    if (BigInt(size) !== before.size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
      after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error('实测原件在读取期间发生变化，请使用已保存的完整文件重试');
    return { sha256: hash.digest('hex'), size };
  } finally { await file.close(); }
}

/** The receipt binds the original bytes and operator-entered values to the frozen plan. */
export async function recordMeasurement(store: ResearchStore, id: string, stepId: string, input: MeasurementInput,
  options: {signal?: AbortSignal} = {}): Promise<Investigation> {
  if (!store.getInvestigation(id).measurements.some(item => item.id === stepId)) throw new Error('找不到这个事前登记的实验');
  const observed: MeasurementInput = {
    control: requiredText(input.control, '实测对照样品'), treatment: requiredText(input.treatment, '实测处理样品'),
    metric: requiredText(input.metric, '实测指标'), unit: requiredText(input.unit, '实测单位'),
    protocol: requiredText(input.protocol, '实际测量协议'), actual_conditions: requiredText(input.actual_conditions, '实际实验条件'),
    control_value: input.control_value, treatment_value: input.treatment_value, raw_file: requiredText(input.raw_file, '原始结果文件'),
  };
  if (![observed.control_value, observed.treatment_value].every(Number.isFinite)) throw new Error('实测值必须是有限数值');
  const { sha256, size } = await fingerprintMeasurement(observed.raw_file, options.signal);
  options.signal?.throwIfAborted();
  return store.transaction(() => {
    const state = store.getInvestigation(id);
    const step = state.measurements.find(item => item.id === stepId);
    if (!step) throw new Error('找不到这个事前登记的实验');
    if (step.result) {
      const { raw_file: oldPath, ...previous } = step.result.input;
      const keys = Object.keys(previous) as (keyof typeof previous)[];
      if (step.result.sha256 === sha256 && keys.every(key => previous[key] === observed[key])) return state;
      throw new Error('这次实测已登记，不能覆盖已提交的结果');
    }
    const deviations = measurementDeviations(step.plan, observed);
    const contrast = !deviations.length ? readContrast(observed.control_value, observed.treatment_value, step.plan.prediction.tolerance) : null;
    const finding: Finding = contrast ? numericalFinding(contrast.delta, step.plan.prediction, contrast.direction) : {
      verdict: 'undetermined', explanation: deviations.length ? '实测与登记方案存在偏差，请复核 ' + deviations.map(d => d.field).join('、') + '。' :
        '实测差值超出可表示的有限范围，已保留原始读数。',
    };
    const hypothesis_assessment = assessFrozenHypotheses(step, contrast?.direction ?? null, sha256);
    const previousFiles = state.measurements.filter(other => other.result?.sha256 === sha256).map(other => other.id);
    step.result = { provenance: 'operator_reported', received_at: nowIso(), input: observed, sha256, raw_bytes: size, finding, deviations,
      same_attachment_measurement_ids: previousFiles, ...(hypothesis_assessment ? { hypothesis_assessment } : {}) };
    state.status = finding.verdict === 'undetermined' ? 'awaiting_evidence' : 'review_ready';
    state.stop_reason = finding.explanation;
    if ((state.factor || (state.min_studies ?? 1) > 1) && !synthesizeInvestigation(state).target_met) {
      state.status = !pendingPaperTargets(state).length ? 'awaiting_evidence' : state.steps.length < state.budget ? 'ready' : 'budget_reached';
      state.stop_reason += ' 实测已登记，文献对照目标仍待满足。';
    }
    return saveInvestigation(store, state);
  });
}
