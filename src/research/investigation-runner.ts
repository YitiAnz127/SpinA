import type { ExperimentStore, PublishedRecord } from '../distillation/store.ts';
import { matchTargetPhase, prepareTargetFormula, sameRatio } from '../distillation/phase-formula.ts';
import type { ResearchStore } from './store.ts';
import { recordRef, resolveSample, targetSamples } from './adapters/preparation-reader.ts';
import { analyzeSampleSeries, conditionVector, reportedOperation } from './study-design.ts';
import { hasGroundedObservation, matchesEvidenceRevision, matchesStudyFactor, observationMatchesMetric, synthesizeInvestigation } from './study-synthesis.ts';
import { reactionScope, requestedOverpotential } from './electrochemistry.ts';
import { searchLocalLiterature } from '../literature/local-index.ts';
import { newId, nowIso } from './contracts.ts';
import { collectInvestigationEvidence, type InvestigationEvidence } from './investigation-evidence.ts';
import { discoverResearchLiterature, normalizeDoi } from './literature-discovery.ts';
import { assessPaperEvidence, checkBudget, newInvestigation, pendingPaperTargets, requiredText, saveInvestigation,
  type Investigation, type PaperTarget, type Prediction } from './investigation.ts';

export interface InvestigationScope {
  question: string;
  metric: string;
  paper_id?: string;
  samples?: string[];
  formula?: string;
  budget?: number;
  prediction?: Prediction;
  database?: string;
  discovery_query?: string;
  factor?: string;
  min_studies?: number;
}

type FormulaTarget = ReturnType<typeof prepareTargetFormula>;

function reportedFormula(value: string | undefined): FormulaTarget {
  try { return prepareTargetFormula(value); } catch { return undefined; }
}
function matchingSamples(record: PublishedRecord, target: FormulaTarget): string[] {
  if (!target) return targetSamples(record).map(sample => sample.local_id);
  const elementKey = [...target.metals].sort().join('|');
  const samples = new Map(record.draft.samples.map(sample => [sample.local_id, sample]));
  const matched = new Set<string>();
  for (const entry of record.match_entries) {
    const sample = samples.get(entry.sample_local_id);
    if (entry.element_key === elementKey && sample && matchTargetPhase(sample, entry.phase_local_id, target, record.sources)) matched.add(sample.local_id);
  }
  return record.draft.samples.filter(sample => matched.has(sample.local_id)).map(sample => sample.local_id);
}

function uniqueTargetFormula(record: PublishedRecord, sample: PublishedRecord['draft']['samples'][number]): FormulaTarget {
  const phases = sample.phases.filter(p => p.role === 'target_spinel');
  if (phases.length !== 1) return;
  const phase = phases[0];
  const target = reportedFormula(phase.formula.raw ?? (typeof phase.formula.value === 'string' ? phase.formula.value : undefined));
  if (target && record.match_entries.some(e => e.sample_local_id === sample.local_id && e.phase_local_id === phase.local_id &&
      e.element_key === [...target.metals].sort().join('|')) && matchTargetPhase(sample, phase.local_id, target, record.sources)) return target;
}

function sampleScope(record: PublishedRecord, ids: string[], factor?: string): NonNullable<PaperTarget['synthesis_samples']> {
  const scope: NonNullable<PaperTarget['synthesis_samples']> = {};
  for (const sample of record.draft.samples.filter(s => ids.includes(s.local_id))) {
    // A composite can be read as a candidate; attributing its whole-sample performance to a sole phase needs separate evidence.
    if (sample.phases.length !== 1) continue;
    const target = uniqueTargetFormula(record, sample);
    if (!target) continue;
    const state = sample.material_state === 'unspecified' ? '' : sample.material_state;
    scope[sample.local_id] = { material: target.text, specimen_state: state };
    if (!factor) continue;
    const fields = [...conditionVector(record, sample.local_id).values()].filter(f => f.comparable && matchesStudyFactor(factor, f));
    const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
    const variableValues = new Set(fields.filter(f => f.key.startsWith('variable:')).map(f => normalize(f.value)));
    const stages = new Set(fields.filter(f => f.key.startsWith('condition:') && (!variableValues.size || variableValues.has(normalize(f.value))))
      .map(field => reportedOperation(record, field)));
    if (stages.size === 1 && !stages.has(undefined)) scope[sample.local_id].factor_stage = [...stages][0];
  }
  return scope;
}

function designPriority(record: PublishedRecord, version: PaperTarget['ref']['version'], samples: string[], factor?: string) {
  let varies = false;
  // A matched pair may not include the first sample of a multi-atmosphere series.
  for (let i = 0; i < samples.length - 1; i++) {
    const design = analyzeSampleSeries(record, version, null, { control: samples[i], samples: samples.slice(i) });
    for (const pair of design.contrasts) {
      if (!pair.varied.some(field => matchesStudyFactor(factor, field))) continue;
      varies = true;
      if (pair.varied.length === 1 && !pair.not_aligned.length && !pair.unreported.length) return { factor_varies: true, controlled_pair: true };
    }
  }
  return { factor_varies: varies, controlled_pair: false };
}

function selectPaper(knowledge: ExperimentStore, id: string, samples: string[], reason: string, formula: FormulaTarget, factor?: string): PaperTarget {
  let { record, ref } = resolveSample(knowledge, id, samples[0]);
  if (ref.version === 'verified' && samples.some(wanted => !record.draft.samples.some(sample => sample.local_id === wanted))) {
    const alternate = knowledge.getPaper(id, 'uncertain');
    if (alternate && samples.every(wanted => alternate.draft.samples.some(sample => sample.local_id === wanted))) {
      record = alternate;
      ref = recordRef(record, 'uncertain');
    }
  }
  const available = !formula && samples.length ? record.draft.samples.map(s => s.local_id) : matchingSamples(record, formula);
  if (!available.length || samples.some(sample => !available.includes(sample)) || new Set(samples).size !== samples.length) {
    throw new Error(`论文 ${id} 缺少对应目标相样品、样品重复或组成不符；当前可选：${available.join('、')}`);
  }
  const selected = samples.length ? [...samples] : available;
  return { ref, samples: selected, doi: record.paper.doi, reason, requested: true,
    synthesis_samples: sampleScope(record, selected, factor), ...designPriority(record, ref.version, selected, factor) };
}

export function startInvestigation(store: ResearchStore, knowledge: ExperimentStore, input: InvestigationScope): Investigation {
  const question = requiredText(input.question, '课题问题');
  let metric = requiredText(input.metric, '结果指标');
  const budget = checkBudget(input.budget ?? 3);
  const request = requestedOverpotential(metric);
  if (request) {
    const questionScope = reactionScope(question), metricScope = reactionScope(metric);
    if (!metricScope && (questionScope === 'HER' || questionScope === 'OER')) metric = `${questionScope} ${metric}`;
    if ((!metricScope && (questionScope === 'mixed' || questionScope === 'ORR')) ||
        (metricScope && questionScope && questionScope !== 'mixed' && questionScope !== metricScope)) {
      throw new Error('课题涉及其他或多种电化学反应，请明确本次核查的单一反应和端点，例如 HER eta10');
    }
  }
  const reaction = requestedOverpotential(metric)?.reaction;
  let formula = input.formula;
  let targetFormula = prepareTargetFormula(formula);
  if (!input.paper_id && !targetFormula) throw new Error('请提供种子论文或目标相化学式');
  if (!input.paper_id && (input.samples?.length || input.prediction)) throw new Error('指定样品或数值预测时请同时提供种子论文');
  const candidates: PaperTarget[] = [];
  const warnings: string[] = [];
  if (input.paper_id) {
    const seed = selectPaper(knowledge, input.paper_id, input.samples ?? [], '用户指定的种子论文', targetFormula, input.factor);
    candidates.push(seed);
    if (!targetFormula && (input.min_studies ?? 1) > 1) {
      // A phase present in every seed sample is a valid search term even when the measured
      // specimen contains other phases. Keep the stricter sampleScope for effect attribution.
      const record = knowledge.getPaper(seed.ref.paper_id, seed.ref.version)!;
      const formulas = record.draft.samples.filter(s => seed.samples.includes(s.local_id)).map(s => uniqueTargetFormula(record, s));
      const first = formulas[0];
      if (first && formulas.length === seed.samples.length && formulas.every(other => other && sameRatio(first, other))) {
        formula = first.text;
        targetFormula = first;
        warnings.push(`按种子论文所选样品的目标相 ${formula} 扩展已入库来源。`);
      } else warnings.push('种子样品没有唯一确定的目标组成，可追加已确认相关的论文。');
    }
  }
  if (targetFormula) {
    const { records, warnings: skipped } = knowledge.readPublishedVersions(false);
    warnings.push(...skipped.map(item => `${item.paper_id}：${item.message}`));
    const ranked: { target: PaperTarget; relevant: boolean }[] = [];
    const keywords = [...(metric.toLowerCase().match(/[a-z]{3,}/g) ?? [])];
    if (reaction) keywords.push(reaction.toLowerCase(), reaction === 'OER' ? 'oxygen evolution' : 'hydrogen evolution');
    for (const { record, version } of records) {
      if (record.paper.paper_id === input.paper_id) continue;
      const samples = matchingSamples(record, targetFormula);
      if (samples.length < 2) continue;
      ranked.push({ target: { ref: recordRef(record, version), samples, doi: record.paper.doi,
        ...designPriority(record, version, samples, input.factor), synthesis_samples: sampleScope(record, samples, input.factor),
        reason: '已核验记录中至少两个目标样品具有相同指定计量式；测量协议和物相仍需原文核对' },
        relevant: keywords.some(word => record.paper.title.toLowerCase().includes(word)) });
    }
    ranked.sort((a, b) => (input.factor ? Number(b.target.factor_varies) - Number(a.target.factor_varies) : 0) ||
      Number(b.relevant) - Number(a.relevant) || Number(b.target.controlled_pair) - Number(a.target.controlled_pair) ||
      a.target.ref.paper_id.localeCompare(b.target.ref.paper_id));
    const seen = new Set(candidates.map(item => normalizeDoi(item.doi)).filter(Boolean));
    for (const { target } of ranked) {
      const doi = normalizeDoi(target.doi);
      if (doi && seen.has(doi)) continue;
      candidates.push(target);
      if (doi) seen.add(doi);
    }
  }
  return newInvestigation(store, { ...input, question, metric, formula, budget, candidates, warnings });
}

export function extendInvestigation(store: ResearchStore, knowledge: ExperimentStore, id: string,
  options: { paper_id?: string; samples?: string[]; budget?: number; recheck?: boolean }): Investigation {
  const state = store.getInvestigation(id);
  if (options.recheck && !options.paper_id) throw new Error('复核需要明确指定已查的论文编号');
  if (options.budget !== undefined) {
    if (checkBudget(options.budget) < state.budget) throw new Error('续查的总预算不能减少');
    state.budget = options.budget;
  }
  if (options.paper_id) {
    const target = selectPaper(knowledge, options.paper_id, options.samples ?? [], '研究者补充的文献', prepareTargetFormula(state.formula), state.factor);
    const index = state.candidates.findIndex(item => item.ref.paper_id === options.paper_id);
    const prior = state.steps.filter(step => step.target.ref.paper_id === options.paper_id);
    if (prior.length) {
      if (prior.some(step => !step.result && !step.source_error)) throw new Error('该论文已有取证进行中，请直接恢复');
      if (!options.recheck) throw new Error('该论文已有步骤。原件补齐或需要复核时请明确指定 recheck');
      target.attempt = prior.length + 1;
      target.reason = '研究者明确要求重新取证；保留以往步骤';
    } else if (options.recheck) throw new Error('该论文尚无取证步骤，直接新增论文即可');
    const doi = normalizeDoi(target.doi);
    if (doi && state.candidates.some(item => item.ref.paper_id !== target.ref.paper_id && normalizeDoi(item.doi) === doi)) throw new Error('课题中已有相同 DOI 的论文');
    if (index !== -1) state.candidates.splice(index, 1);
    state.candidates.unshift(target);
  }
  if (state.status !== 'awaiting_measurement' && !state.steps.some(step => !step.result && !step.source_error)) {
    state.status = 'ready'; state.stop_reason = '';
  }
  return saveInvestigation(store, state);
}

function remaining(state: Investigation) {
  const available = pendingPaperTargets(state);
  const prioritizeDesign = Boolean(state.factor || state.steps.at(-1)?.result?.evidence.contrasts.some(pair => pair.confounded));
  available.sort((a, b) => Number(Boolean(b.requested)) - Number(Boolean(a.requested)) ||
    (state.factor ? Number(Boolean(b.factor_varies)) - Number(Boolean(a.factor_varies)) : 0) ||
    (prioritizeDesign ? Number(Boolean(b.controlled_pair)) - Number(Boolean(a.controlled_pair)) : 0) ||
    Number(Boolean(b.indexed_pages)) - Number(Boolean(a.indexed_pages)));
  return available;
}

async function findCandidatePages(root: string, state: Investigation, knowledge: ExperimentStore, signal?: AbortSignal) {
  if (state.steps.length || state.candidates.length < 2) return;
  const query = [state.metric, state.factor].filter(Boolean).join(' ');
  try {
    const pages = await searchLocalLiterature(root, { query, limit: 20 }, { signal, paperIds: state.candidates.map(c => c.ref.paper_id) });
    for (const hit of pages.hits) {
      const target = state.candidates.find(t => t.ref.paper_id === hit.source.paper_id);
      if (!target || target.indexed_pages) continue;
      const record = knowledge.getPaper(target.ref.paper_id, target.ref.version);
      if (!record || record.revision !== target.ref.revision || record.verified_at !== target.ref.verified_at) continue;
      const bound = record.sources.some(s => s.path === hit.source.path && s.kind === hit.source.kind && (!s.sha256 || s.sha256 === hit.source.sha256));
      if (bound) target.indexed_pages = { source: hit.source.path, sha256: hit.source.sha256, pages: hit.pages };
    }
  } catch (error) {
    signal?.throwIfAborted();
    state.warnings.push(`本地全文排序不可用，按制备记录选取候选：${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertFrozenEvidence(evidence: InvestigationEvidence, target: PaperTarget, metric: string, originals: PublishedRecord['sources']) {
  const normalize = (value: string) => value.normalize('NFKC').replace(/[−–]/g,'-').replace(/\s+/gu,' ').trim();
  const samples = new Set(target.samples);
  if (evidence.paper_id !== target.ref.paper_id || !matchesEvidenceRevision(evidence.record_ref, target.ref) ||
    normalize(evidence.metric) !== normalize(metric) || evidence.sample_ids.length !== samples.size ||
    new Set(evidence.sample_ids).size !== samples.size || evidence.sample_ids.some(sample => !samples.has(sample))) {
    throw new Error('取证结果必须对应事前冻结的论文、修订、指标和样品');
  }
  if (evidence.observations.some(row => !hasGroundedObservation(row, evidence))) {
    throw new Error('取证结果含无法定位到冻结样品、修订和原文页的观察');
  }
  for (const source of evidence.sources) {
    if (!source.pages_read) continue;
    const original = originals.find(item => item.id === source.id && item.path === source.path && item.kind === source.kind);
    if (!original || (original.sha256 && original.sha256 !== source.sha256)) throw new Error('取证来源与冻结论文所登记的原件不符');
  }
  for (const pair of evidence.contrasts) {
    if (pair.control === pair.treatment || !samples.has(pair.control) || !samples.has(pair.treatment)) throw new Error('对照样品不属于冻结的样品对');
    if (!pair.comparable && pair.raw_delta == null && pair.delta == null) continue;
    const [a,b] = [pair.control,pair.treatment].map(sample => evidence.observations.filter(row => row.sample_id === sample && row.endpoint === pair.metric_label));
    if (a.length !== 1 || b.length !== 1 || a[0].unit !== b[0].unit || a[0].unit !== pair.unit) {
      throw new Error('对照缺少同指标同单位的两个唯一原文数值');
    }
    if (pair.comparable && (!observationMatchesMetric(a[0],metric) || !observationMatchesMetric(b[0],metric) ||
        a[0].source_id !== b[0].source_id || a[0].page !== b[0].page || a[0].table !== b[0].table)) {
      throw new Error('可比对照须绑定冻结指标的同一端点、反应和原表');
    }
    const delta = Number((b[0].value - a[0].value).toPrecision(12));
    if (!Number.isFinite(delta) || (pair.raw_delta != null && pair.raw_delta !== delta) ||
        (pair.comparable ? pair.delta !== delta || a[0].conflicts?.length || b[0].conflicts?.length : pair.delta != null)) {
      throw new Error('对照差值或可比性与绑定的原文数值不一致');
    }
  }
}

function staleTarget(knowledge: ExperimentStore, target: PaperTarget) {
  const record = knowledge.getPaper(target.ref.paper_id, target.ref.version);
  return !record || record.revision !== target.ref.revision || record.verified_at !== target.ref.verified_at;
}
function markStale(store: ResearchStore, state: Investigation, step: Investigation['steps'][number]) {
  step.source_error = { at: nowIso(), reason: '冻结的制备记录已更新或不可用。该步骤未产生科学观察。' };
  state.status = remaining(state).length ? (state.steps.length >= state.budget ? 'budget_reached' : 'ready') : 'awaiting_evidence';
  state.stop_reason = step.source_error.reason;
  return saveInvestigation(store, state);
}

/** Each source read is read-only and replayable. Persist its prediction before doing any I/O. */
export async function runInvestigation(store: ResearchStore, knowledge: ExperimentStore, root: string, id: string,
  options: { steps?: number; signal?: AbortSignal; collect?: typeof collectInvestigationEvidence; discover?: typeof discoverResearchLiterature } = {}): Promise<Investigation> {
  let state = store.getInvestigation(id);
  const max = checkBudget(options.steps ?? state.budget);
  if (state.status === 'ready') await findCandidatePages(root, state, knowledge, options.signal);
  for (let iteration = 0; iteration < max; iteration++) {
    options.signal?.throwIfAborted();
    if (state.status !== 'ready' && state.status !== 'running') break;
    let current = state.steps.at(-1);
    if (!current || current.result || current.source_error) {
      const target = remaining(state)[0];
      if (state.steps.length >= state.budget || !target) {
        state.status = target ? 'budget_reached' : 'awaiting_evidence';
        state.stop_reason = target ? '本课题的论文预算已用完。' : '已核查指定范围，等待补充来源或测量。';
        state = saveInvestigation(store, state);
        break;
      }
      const seed = state.prediction_ref;
      const prediction = seed && seed.paper_id === target.ref.paper_id && seed.version === target.ref.version &&
        seed.revision === target.ref.revision && seed.verified_at === target.ref.verified_at && state.prediction &&
        [state.prediction.control, state.prediction.treatment].every(sample => target.samples.includes(sample)) ? state.prediction : null;
      const expected = prediction
        ? `${prediction.treatment} 相对 ${prediction.control} 的 ${state.metric} 预期 ${prediction.direction}，容差 ${prediction.tolerance} ${prediction.unit}`
        : `核查 ${target.ref.paper_id} 是否有${state.factor ? '只改变「' + state.factor + '」的' : '可匹配的'} ${state.metric} 样品对照与测量条件`;
      current = { id: newId('step'), target, expected, prediction, planned_at: nowIso() };
      state.steps.push(current);
      state.status = 'running'; state.stop_reason = '';
      state = saveInvestigation(store, state);
    }
    const frozen = current.target.ref;
    const original = knowledge.getPaper(frozen.paper_id, frozen.version);
    if (!original || original.revision !== frozen.revision || original.verified_at !== frozen.verified_at) {
      state = markStale(store,state,current);
      continue;
    }
    const reservedId = current.id, reservedMetric = state.metric;
    let evidence: InvestigationEvidence | undefined, failed: { error: unknown } | undefined;
    try {
      evidence = await (options.collect ?? collectInvestigationEvidence)(root, knowledge,
        { paper_id: frozen.paper_id, record_ref: frozen, metric: reservedMetric, samples: current.target.samples }, options.signal);
      assertFrozenEvidence(evidence, current.target, reservedMetric, original.sources);
    } catch (error) { failed = {error}; }
    options.signal?.throwIfAborted();
    // A completed read can coexist with a separate hypothesis revision made during I/O.
    state = store.getInvestigation(id);
    current = state.steps.at(-1);
    if (!current || current.id !== reservedId || current.result || current.source_error ||
        state.metric !== reservedMetric || !matchesEvidenceRevision(current.target.ref, frozen)) {
      throw new Error('课题已由另一个请求更新，请重新读取进度后继续');
    }
    if (staleTarget(knowledge, current.target)) { state = markStale(store,state,current); continue; }
    if (failed || !evidence) {
      const error = failed?.error ?? new Error('提取器没有返回取证结果');
      current.read_failures = {count:(current.read_failures?.count ?? 0)+1,last_at:nowIso(),
        last_error:(error instanceof Error ? error.message : String(error)).slice(0,1000)};
      state.stop_reason = '本次取证未完成，恢复时将重试已登记的同一步骤。';
      saveInvestigation(store,state);
      throw error;
    }
    const finding = assessPaperEvidence(evidence, current.prediction, state.factor);
    current.result = { evidence, finding, completed_at: nowIso() };
    const goal = state.factor || (state.min_studies ?? 1) > 1 ? synthesizeInvestigation(state) : undefined;
    const testedSeed = state.prediction ? [...state.steps].reverse().find(step => step.prediction && step.result) : undefined;
    const seedUnresolved = Boolean(state.prediction && (!testedSeed || testedSeed.result?.finding.verdict === 'undetermined'));
    const needsMore = goal ? !goal.target_met || seedUnresolved : finding.verdict === 'undetermined' || evidence.counterevidence.length > 0 ||
      (!current.prediction && evidence.contrasts.some(pair => pair.confounded)) ||
      !evidence.contrasts.some(pair => pair.comparable && pair.assessment.status === 'single_variable_contrast');
    const goalReason = goal && (goal.min_studies > 1
      ? `同一比较协议已对齐 ${goal.counts.aligned_studies}/${goal.min_studies} 个文献来源。`
      : `有目标变量单因素对照的文献来源为 ${goal.counts.controlled_studies} 个。`);
    const pending = remaining(state).length;
    if (!needsMore) {
      state.status = 'review_ready'; state.stop_reason = (goalReason ?? '') + '已得到可复核的对照。每项预测仅由其绑定样品检验。';
    } else if (goal?.target_met && seedUnresolved) {
      state.status = 'awaiting_evidence'; state.stop_reason = (goalReason ?? '') + '指定样品对的事前预测仍待验证，需补充该样品对的证据。';
    } else if (!pending) {
      state.status = 'awaiting_evidence'; state.stop_reason = (goalReason ?? '') + (evidence.next_actions[0] ?? '现有来源用尽，需补充同协议对照或实测。');
    } else if (state.steps.length >= state.budget) {
      state.status = 'budget_reached'; state.stop_reason = (goalReason ?? '') + '已达到本轮论文总预算，仍有待核查候选。';
    } else {
      state.status = 'ready'; state.stop_reason = '仍缺可区分的观察，继续查另一个研究来源。';
    }
    state = saveInvestigation(store, state);
  }
  // External discovery is opt-in and uses only the public search string, never local evidence.
  if (state.status === 'awaiting_evidence' && state.discovery && !state.discovery.result) {
    options.signal?.throwIfAborted();
    const excluded = knowledge.readPublishedVersions().records.map(item => item.record.paper.doi);
    try {
      state.discovery.result = await (options.discover ?? discoverResearchLiterature)(state.discovery.query, excluded, { signal: options.signal, limit: 5 });
      delete state.discovery.last_error;
    } catch (error) {
      options.signal?.throwIfAborted();
      state.discovery.last_error = error instanceof Error ? error.message : String(error);
    }
    state = saveInvestigation(store, state);
  }
  return state;
}
