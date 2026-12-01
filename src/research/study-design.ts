import { preparationChain } from '../distillation/preparation.ts';
import { checkContinuity, fingerprintDraft, type SampleFingerprint } from './specimen-identity.ts';
import { preparationVariables, type Fact } from '../distillation/schema.ts';
import { stepSynonyms } from '../distillation/synonyms.ts';
import type { PublishedRecord, RecordReference } from '../distillation/store.ts';
import type { Observation, ResearchStore, ScientificClaim } from './store.ts';

/**
 * F2: within-paper sample series.
 *
 * This compares experimental design, not performance: which variables the authors actually
 * changed, which were held constant, which are unreported, and whether the reported
 * observations can support a single-variable attribution.
 */

export interface ConditionField {
  key: string;
  label: string;
  value: string;
  status: Fact['status'];
  comparable: boolean;
  sample_id: string;
  field_path: string;
  /** Original reported operation that owns this condition, or its uniquely bound variable. */
  operation?: string;
  /** On a variable, the step condition reporting the same physical setting. */
  equivalent_field_path?: string;
  equivalent_key?: string;
}

export interface FieldDifference {
  key: string;
  label: string;
  control: ConditionField;
  treatment: ConditionField;
}

/** The operation on the recorded step that owns a condition, including an inherited one. */
export function reportedOperation(record: PublishedRecord, field: ConditionField): string | undefined {
  if (!field.key.startsWith('condition:') && !field.equivalent_field_path) return undefined;
  const path = field.equivalent_field_path ?? field.field_path;
  const sample = record.draft.samples.find(s => s.local_id === field.sample_id);
  const step = sample?.steps.find(s => path.startsWith(`samples.${field.sample_id}.steps.${s.local_id}.conditions.`));
  if (step?.operation.status !== 'reported') return undefined;
  return String(step.operation.raw ?? step.operation.value ?? '').trim() || undefined;
}

export interface UnresolvedField {
  key: string;
  label: string;
  reason: 'unreported' | 'not_aligned';
  control: ConditionField | null;
  treatment: ConditionField | null;
}

export interface ObservationComparison {
  metric: string;
  control: Observation | null;
  treatment: Observation | null;
  /** Strict comparability: same unit, method, context and record revision. */
  comparable: boolean;
  comparability: 'comparable' | 'incomparable';
  delta: number | null;
  reason: string;
  context_status: 'matched' | 'unknown' | 'mismatched';
  evidence_version: {
    control: RecordReference | null;
    treatment: RecordReference | null;
    current: RecordReference;
    status: 'current' | 'stale' | 'unbound';
  };
}

export interface SeriesContrast {
  sample_id: string;
  varied: FieldDifference[];
  held_constant: ConditionField[];
  unreported: UnresolvedField[];
  not_aligned: UnresolvedField[];
  confounded: boolean;
  observations: ObservationComparison[];
  assessment: {
    status: 'insufficient_observations' | 'cannot_isolate_variable' | 'measurement_not_comparable' | 'single_variable_contrast' | 'no_variation' | 'partially_controlled' | 'unresolved_design';
    explanation: string;
  };
}

export interface StudyContrast {
  paper_id: string;
  record_ref: RecordReference;
  control: string;
  series: { sample_ids: string[]; basis: 'shared_preparation' | 'same_paper_target_phase' };
  contrasts: SeriesContrast[];
  author_claims: { claim_id: string; statement: string; stance: string }[];
  unresolved: string[];
  provenance: 'deterministic_analysis';
}

const normalizeValue = (value: string) => value.normalize('NFKC').toLowerCase()
  .replace(/[−–—]/g, '-').replace(/℃/g, '°c').replace(/\s+/g, ' ').trim();

const display = (fact: Fact): string => {
  if (fact.status === 'not_reported' || fact.status === 'source_missing') return '';
  const value = Array.isArray(fact.value) ? fact.value.join('、') : fact.value;
  const text = fact.raw ?? (value === null ? '' : String(value));
  return fact.unit && typeof text === 'string' && !text.includes(fact.unit) ? `${text} ${fact.unit}` : String(text);
};

function field(key: string, label: string, fact: Fact, sampleId: string, fieldPath: string): ConditionField {
  const text = display(fact);
  return {
    key, label, value: text, status: fact.status,
    comparable: fact.status === 'reported' && Boolean(text.trim()), sample_id: sampleId, field_path: fieldPath,
  };
}

type OwnedFact = { name: string; fact: Fact; field: ConditionField; stepId?: string };
const nameWords = (s: string) => normalizeValue(s).replace(/[_-]+/g, ' ');

function sameSetting(variable: OwnedFact, condition: OwnedFact) {
  if (!variable.field.comparable || !condition.field.comparable) return false;
  const name = nameWords(variable.name), dimension = nameWords(condition.name);
  if (name !== dimension && !name.endsWith(' ' + dimension)) return false;
  // Keep unit case (e.g. mM vs mm), normalize number/unit spacing, and retain inequalities.
  const spelling = (s: string) => s.normalize('NFKC').replace(/[−–]/g, '-').replace(/(?<=\d)\s+(?=[°\p{L}%µ])/gu, '').replace(/\s+/gu, ' ').trim();
  if (spelling(variable.field.value) !== spelling(condition.field.value)) return false;
  const a = variable.fact.unit?.normalize('NFKC'), b = condition.fact.unit?.normalize('NFKC');
  if ((a && b && a !== b) || (!a && !b && /^[+\-\d.]+$/.test(variable.field.value))) return false;
  const qualifier = name.slice(0, name.length - dimension.length).trim();
  const generic = !qualifier || ['treatment', 'processing', 'process', 'synthesis', 'experimental', 'target'].includes(qualifier);
  const operation = nameWords(condition.field.operation ?? '');
  const verbs = stepSynonyms(qualifier);
  const explicit = !!qualifier && !generic && (qualifier === nameWords(condition.stepId ?? '') ||
    qualifier === operation || (verbs.length > 1 && !/followed by|\bthen\b|\bbefore\b|\bafter\b|随后|然后/u.test(operation) &&
      verbs.some(alias => (' ' + operation.replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ').includes(' ' + nameWords(alias) + ' '))));
  if (!generic && !explicit) return false;
  if (explicit) return true;
  return variable.fact.evidence.some(x => x.quote.trim() && condition.fact.evidence.some(y =>
    x.source_id === y.source_id && x.page === y.page && x.quote.trim() === y.quote.trim() &&
    (!x.location || !y.location || x.location === y.location)));
}

/** Build a comparable condition vector from a sample and its explicit shared ancestors. */
export function conditionVector(record: PublishedRecord, sampleId: string): Map<string, ConditionField> {
  const chain = preparationChain(record.draft, sampleId);
  const fields = new Map<string, ConditionField>();
  const occurrences = new Map<string, number>();
  const next = (base: string, numbered = false) => {
    const n = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, n);
    return numbered || n > 1 ? base + '#' + n : base;
  };
  const add = (item: ConditionField) => { fields.set(item.key, item); return item; };
  for (const sample of chain) {
    const variables: OwnedFact[] = [], conditions: OwnedFact[] = [];
    for (const variable of preparationVariables(sample)) {
      const item = add(field(next(`variable:${variable.name}`), `变量 ${variable.name}`, variable.fact, sample.local_id,
        `samples.${sample.local_id}.variables.${variable.name}`));
      variables.push({ name: variable.name, fact: variable.fact, field: item });
    }
    for (const step of sample.steps) {
      for (const condition of step.conditions) {
        const key = next(`condition:${condition.name}`, true);
        const ordinal = key.slice(key.lastIndexOf('#'));
        const item = add(field(key, `条件 ${condition.name}${ordinal === '#1' ? '' : ' ' + ordinal}`, condition.fact, sample.local_id,
          `samples.${sample.local_id}.steps.${step.local_id}.conditions.${condition.name}`));
        if (step.operation.status === 'reported') {
          const op = String(step.operation.raw ?? step.operation.value ?? '').trim();
          if (op) item.operation = op;
        }
        conditions.push({ name: condition.name, fact: condition.fact, field: item, stepId: step.local_id });
      }
    }
    for (const variable of variables) {
      const candidates = conditions.filter(condition => sameSetting(variable, condition));
      if (candidates.length !== 1) continue;
      variable.field.equivalent_field_path = candidates[0].field.field_path;
      variable.field.equivalent_key = candidates[0].field.key;
      if (candidates[0].field.operation) variable.field.operation = candidates[0].field.operation;
    }
    if (sample.method.status === 'reported' || sample.method.raw) {
      add(field(next('method'), '方法', sample.method, sample.local_id, `samples.${sample.local_id}.method`));
    }
    const materials = sample.materials.map(material => display(material.identity)).filter(Boolean).sort();
    if (materials.length) {
      add({
        key: next('materials.set'), label: '原料集合', value: materials.join('；'), status: 'reported', comparable: true,
        sample_id: sample.local_id, field_path: `samples.${sample.local_id}.materials`,
      });
    }
  }
  return fields;
}

/** The public ordinal locates a field within one chain. Pair it across chains by owner and operation. */
function alignedSlots(fields: Map<string, ConditionField>, chain: string[], other: string[]) {
  const aligned = new Map<string, ConditionField>(), counts = new Map<string, number>();
  const shared = new Set(other);
  for (const f of fields.values()) {
    if (shared.has(f.sample_id)) { aligned.set(JSON.stringify(['shared', f.field_path]), f); continue; }
    const depth = chain.indexOf(f.sample_id);
    const owner = depth === chain.length - 1 ? 'target' : chain.length === other.length ? 'layer:' + depth : 'unpaired:' + f.sample_id;
    const name = f.key.replace(/#\d+$/, '');
    const operation = f.key.startsWith('condition:') ? (f.operation ? normalizeValue(f.operation) : 'unreported:' + f.field_path) : '';
    const slot = JSON.stringify([owner, name, operation]);
    const n = (counts.get(slot) ?? 0) + 1;
    counts.set(slot, n); aligned.set(slot + '#' + n, f);
  }
  return aligned;
}

function compareFields(control: Map<string, ConditionField>, treatment: Map<string, ConditionField>, controlChain: string[], treatmentChain: string[]) {
  const varied: FieldDifference[] = [], held: ConditionField[] = [], unreported: UnresolvedField[] = [], notAligned: UnresolvedField[] = [];
  const a = alignedSlots(control, controlChain, treatmentChain), b = alignedSlots(treatment, treatmentChain, controlChain);
  const pairs = [...new Set([...a.keys(), ...b.keys()])].map(slot => ({ left: a.get(slot) ?? null, right: b.get(slot) ?? null }));
  const pairedConditions = pairs.filter(p => p.left?.key.startsWith('condition:') && p.right?.key.startsWith('condition:'));
  const pairedLeft = new Set(pairedConditions.map(p => p.left!.field_path)), pairedRight = new Set(pairedConditions.map(p => p.right!.field_path));
  const compared = new Set<string>();
  // Variables are visited before their conditions. A bound descriptive variable retains the
  // physical field path & operation, and only the exact same fact pair is counted once.
  for (const { left, right } of pairs) {
    const key = (left ?? right)!.key;
    if (left && right) {
      const facts = JSON.stringify([left.equivalent_field_path ?? left.field_path, right.equivalent_field_path ?? right.field_path]);
      if (compared.has(facts)) continue;
      compared.add(facts);
      if (left.comparable && right.comparable) {
        if (normalizeValue(left.value) === normalizeValue(right.value)) held.push(left);
        else varied.push({ key, label: left.label, control: left, treatment: right });
      } else unreported.push({ key, label: left.label, reason: 'unreported', control: left, treatment: right });
    } else {
      const present = left ?? right;
      if (!present) continue;
      if (present.equivalent_field_path && (left ? pairedLeft : pairedRight).has(present.equivalent_field_path)) continue;
      if (!present.comparable) unreported.push({ key, label: present.label, reason: 'unreported', control: left, treatment: right });
      else notAligned.push({ key, label: present.label, reason: 'not_aligned', control: left, treatment: right });
    }
  }
  return { varied, held, unreported, notAligned };
}

function compareObservations(store: ResearchStore | null, paperId: string, control: string, treatment: string, currentRef: RecordReference, current: SampleFingerprint[] = []): ObservationComparison[] {
  if (!store) return [];
  const byMetric = (sampleId: string) => {
    const map = new Map<string, Observation[]>();
    for (const observation of store.listObservations(paperId, sampleId)) {
      const key = observation.metric.normalize('NFKC').toLowerCase().trim();
      const group = map.get(key) ?? [];
      group.push(observation);
      map.set(key, group);
    }
    return map;
  };
  const versionStatus = (observation: Observation | null): 'current' | 'stale' | 'unbound' => {
    if (!observation?.record_ref) return 'unbound';
    const ref = observation.record_ref;
    return ref.version === currentRef.version && ref.revision === currentRef.revision && ref.verified_at === currentRef.verified_at ? 'current' : 'stale';
  };
  const left = byMetric(control), right = byMetric(treatment);
  const results: ObservationComparison[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const controls = left.get(key) ?? [], treatments = right.get(key) ?? [];
    if (controls.length > 1 || treatments.length > 1) {
      for (const item of controls) results.push({ metric: key, control: item, treatment: null, comparable: false, comparability: 'incomparable', delta: null, context_status: 'unknown', evidence_version: { control: item.record_ref ?? null, treatment: null, current: currentRef, status: versionStatus(item) }, reason: '同一指标有多个观测，请指定配对' });
      for (const item of treatments) results.push({ metric: key, control: null, treatment: item, comparable: false, comparability: 'incomparable', delta: null, context_status: 'unknown', evidence_version: { control: null, treatment: item.record_ref ?? null, current: currentRef, status: versionStatus(item) }, reason: '同一指标有多个观测，请指定配对' });
      continue;
    }
    const a = controls[0] ?? null, b = treatments[0] ?? null;
    const statuses = [versionStatus(a), versionStatus(b)];
    const evidenceVersion = {
      control: a?.record_ref ?? null, treatment: b?.record_ref ?? null, current: currentRef,
      status: statuses.includes('stale') ? 'stale' as const : statuses.every(status => status === 'unbound') ? 'unbound' as const : 'current' as const,
    };
    if (!a || !b) {
      results.push({ metric: key, control: a, treatment: b, comparable: false, comparability: 'incomparable', delta: null, context_status: 'unknown', evidence_version: evidenceVersion, reason: '只有一方报告了该指标，不能比较' });
      continue;
    }
    if ((a.unit ?? '') !== (b.unit ?? '')) {
      results.push({ metric: key, control: a, treatment: b, comparable: false, comparability: 'incomparable', delta: null, context_status: 'unknown', evidence_version: evidenceVersion, reason: `单位不同（${a.unit ?? '未记录'} vs ${b.unit ?? '未记录'}）` });
      continue;
    }
    if (evidenceVersion.status === 'stale') {
      const refs = [a.record_ref, b.record_ref].filter((ref): ref is RecordReference => Boolean(ref)).map(ref => `r${ref.revision}@${ref.verified_at}`);
      // The fingerprint separates "the paper was re-distilled" from "this sample is now a
      // different material", which changes what the reader has to do next.
      const continuity = [a, b].map(observation => checkContinuity(observation.sample_fingerprint ?? null, current, observation.sample_id));
      const changed = continuity.filter(item => item.status === 'redefined' || item.status === 'missing');
      const detail = changed.length
        ? `样品已不是原记录中的材料：${changed.map(item => item.explanation).join('；')}`
        : continuity.every(item => item.status === 'same_specimen' || item.status === 'unverifiable')
          ? '样品化学指纹未变，但修订已更新；需按当前版本复核数值后再用'
          : `样品归属需人工确认：${continuity.map(item => item.explanation).join('；')}`;
      results.push({ metric: key, control: a, treatment: b, comparable: false, comparability: 'incomparable', delta: null, context_status: 'unknown', evidence_version: evidenceVersion,
        reason: `观察绑定修订 ${refs.join('、')}，当前记录为 r${currentRef.revision}@${currentRef.verified_at}；${detail}` });
      continue;
    }
    const contextKeys = new Set([...Object.keys(a.context), ...Object.keys(b.context)]);
    const mismatch = [...contextKeys].filter(contextKey => (a.context[contextKey] ?? '') !== (b.context[contextKey] ?? ''));
    const numericA = typeof a.value === 'number' ? a.value : Number(a.value);
    const numericB = typeof b.value === 'number' ? b.value : Number(b.value);
    const delta = Number.isFinite(numericA) && Number.isFinite(numericB) ? Number((numericB - numericA).toFixed(6)) : null;
    if (mismatch.length) {
      results.push({ metric: key, control: a, treatment: b, comparable: false, comparability: 'incomparable', delta: null, context_status: 'mismatched', evidence_version: evidenceVersion, reason: `测量条件不一致：${mismatch.join('、')}` });
      continue;
    }
    const methodMissing = !a.method?.trim() || !b.method?.trim();
    const contextMissing = !contextKeys.size || [...contextKeys].some(contextKey => !a.context[contextKey]?.trim() || !b.context[contextKey]?.trim());
    if (methodMissing || a.method !== b.method || contextMissing) {
      results.push({ metric: key, control: a, treatment: b, comparable: false, comparability: 'incomparable', delta: null, context_status: 'unknown', evidence_version: evidenceVersion,
        reason: '单位、测量方法或测量条件缺失或不一致，不能建立定量对比' });
      continue;
    }
    results.push({ metric: key, control: a, treatment: b, comparable: true, comparability: 'comparable', delta, context_status: 'matched', evidence_version: evidenceVersion,
      reason: delta === null ? '双方均报告且条件一致（非数值指标）' : `同单位、同测量方法及条件下差值 ${delta}` });
  }
  return results;
}

function assess(contrast: Omit<SeriesContrast, 'assessment'>): SeriesContrast['assessment'] {
  const comparable = contrast.observations.filter(item => item.comparable);
  const anyObservation = contrast.observations.length > 0;
  const gaps = contrast.unreported.length + contrast.not_aligned.length;
  if (contrast.confounded) {
    return {
      status: 'cannot_isolate_variable',
      explanation: `同时改变了 ${contrast.varied.length} 个变量（${contrast.varied.map(item => item.label).join('、')}），不能把观察差异单独归因于其中任何一个。`,
    };
  }
  if (contrast.varied.length === 0) {
    return gaps
      ? { status: 'unresolved_design', explanation: `没有识别到已报告的变量差异，但有 ${gaps} 个条件未报告或名称未对齐，无法确认设计是否只改变了一个变量。` }
      : { status: 'no_variation', explanation: '与对照相比没有识别到已报告的变量差异。' };
  }
  if (gaps) {
    return {
      status: 'partially_controlled',
      explanation: `只有「${contrast.varied[0].label}」在已报告字段中不同，但仍有 ${gaps} 个条件未报告或未对齐，不能断言其他条件保持一致。`,
    };
  }
  if (!anyObservation) {
    return { status: 'insufficient_observations', explanation: '设计上只有一个变量不同，但库内没有绑定到这两个样品的结果观察，无法判断效应。' };
  }
  if (!comparable.length) {
    return { status: 'measurement_not_comparable', explanation: '有观察记录，但单位、测量方法、测量条件或记录修订版不一致，不能直接比较。' };
  }
  return { status: 'single_variable_contrast', explanation: `只有「${contrast.varied[0].label}」不同，且有同方法、同条件的可比观察；这仍只是对照关系，不是因果证明。` };
}

export interface SeriesOptions { control?: string; samples?: string[] }

/** Analyze a within-paper series; cross-paper pooling is deliberately not supported. */
export function analyzeSampleSeries(record: PublishedRecord, version: RecordReference['version'], store: ResearchStore | null, options: SeriesOptions = {}): StudyContrast {
  const targetSamples = record.draft.samples.filter(sample => sample.phases.some(phase => phase.role === 'target_spinel'));
  const selected = options.samples?.length
    ? options.samples.map(id => {
        const sample = record.draft.samples.find(item => item.local_id === id);
        if (!sample) throw new Error(`样品不存在：${id}`);
        return sample;
      })
    : targetSamples;
  if (new Set(selected.map(sample => sample.local_id)).size !== selected.length) throw new Error('系列分析需要不同的样品');
  if (selected.length < 2) throw new Error('系列分析至少需要两个含目标相的样品');
  const vectors = new Map(selected.map(sample => [sample.local_id, conditionVector(record, sample.local_id)]));
  const control = options.control ?? [...vectors.entries()]
    .sort((a, b) => [...b[1].values()].filter(item => item.comparable).length - [...a[1].values()].filter(item => item.comparable).length || a[0].localeCompare(b[0]))[0][0];
  if (!vectors.has(control)) throw new Error(`对照样品不存在：${control}`);
  const controlVector = vectors.get(control)!;

  const unresolved: string[] = [];
  // A series shares at least one node in its preparation chains (the control itself may be that node).
  const chainIds = new Map(selected.map(sample => [sample.local_id, preparationChain(record.draft, sample.local_id).map(item => item.local_id)]));
  const chains = [...chainIds.values()].map(ids => new Set(ids));
  const sharedAncestor = [...chains[0]].some(id => chains.every(chain => chain.has(id)));
  if (!sharedAncestor) unresolved.push('样品不共享同一显式父流程；系列关系按同论文目标相样品推断，需人工确认是否同批实验');
  unresolved.push('条件比较按文本归一化；不同单位的同一物理量不会被自动换算，可能被记为不同。');
  unresolved.push('空字段按“未报告”处理，不视为控制变量一致。');

  const contrasts: SeriesContrast[] = selected.filter(sample => sample.local_id !== control).map(sample => {
    const compared = compareFields(controlVector, vectors.get(sample.local_id)!, chainIds.get(control)!, chainIds.get(sample.local_id)!);
    const observations = compareObservations(store, record.paper.paper_id, control, sample.local_id,
      { paper_id: record.paper.paper_id, version, revision: record.revision, verified_at: record.verified_at },
      fingerprintDraft(record.draft));
    const partial = {
      sample_id: sample.local_id, varied: compared.varied, held_constant: compared.held,
      unreported: compared.unreported, not_aligned: compared.notAligned,
      confounded: compared.varied.length > 1, observations,
    };
    return { ...partial, assessment: assess(partial) };
  });

  const claims: ScientificClaim[] = (store?.listClaims(record.paper.paper_id) ?? []).filter(claim => claim.kind === 'author_interpretation');
  return {
    paper_id: record.paper.paper_id,
    record_ref: { paper_id: record.paper.paper_id, version, revision: record.revision, verified_at: record.verified_at },
    control,
    series: { sample_ids: selected.map(sample => sample.local_id), basis: sharedAncestor ? 'shared_preparation' : 'same_paper_target_phase' },
    contrasts,
    author_claims: claims.map(claim => ({ claim_id: claim.claim_id, statement: claim.statement, stance: claim.stance })),
    unresolved,
    provenance: 'deterministic_analysis',
  };
}
