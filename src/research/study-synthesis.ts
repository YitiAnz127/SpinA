import { parseQuantity } from '../distillation/numeric.ts';
import type { Evidence } from '../distillation/schema.ts';
import type { RecordReference } from '../distillation/store.ts';
import type { Investigation, PaperTarget } from './investigation.ts';
import type { InvestigationContrast, InvestigationEvidence, InvestigationObservation } from './investigation-evidence.ts';
import { prepareTargetFormula, sameRatio } from '../distillation/phase-formula.ts';
import { reactionScope, requestedOverpotential } from './electrochemistry.ts';
import { normalizeDoi } from './literature-discovery.ts';
import type { FieldDifference } from './study-design.ts';

type Step = Investigation['steps'][number];
type SampleScope = { material: string; specimen_state: string; factor_stage?: string };
type OutcomeDirection = 'increase' | 'decrease' | 'same_reported_value';
type Protocol = Record<string, string>;
const clean = (s: string) => s.normalize('NFKC').replace(/[−–]/g, '-').replace(/\s+/gu, ' ').trim();
const compact = (s: string) => clean(s).replace(/[µμ]/g, 'u').replace(/[\s^·]/g, '');
const round = (n: number) => Number(n.toPrecision(12));
const reported = (s?: string) => Boolean(s?.trim() && !/^(?:unknown|unspecified|unreported|not (?:reported|specified)|n\/?a|none specified|未报告|未说明|未知|无记录|[-—])$/i.test(s.trim()));

function fieldName(key: string) {
  return clean(key).replace(/^(?:variable|condition):|^(?:条件|变量)\s*/i, '').replace(/#\d+$/, '').replace(/[_-]/g, ' ').replace(/\s+/g, ' ').trim();
}
function factorKind(name: string) {
  if (/(?:^|\s)(?:temperature|temp)$|温度$/iu.test(name)) return 'temperature';
  if (/(?:^|\s)(?:duration|holding time|hold time)$|时长$|保温时间$/iu.test(name)) return 'duration';
  if (/(?:^|\s)(?:atmosphere|gas atmosphere)$|气氛$/iu.test(name)) return 'atmosphere';
  return name;
}
interface FactorField {
  key: string; label?: string; control?: { equivalent_key?: string }; treatment?: { equivalent_key?: string };
}
export function matchesStudyFactor(factor: string | undefined, field: FactorField | string): boolean {
  if (!factor?.trim()) return true;
  if (/^(?:variable|condition):|#\d+$/.test(factor.trim())) {
    const key = factor.trim();
    return key === (typeof field === 'string' ? field : field.key) ||
      (typeof field !== 'string' && field.control?.equivalent_key === key && field.treatment?.equivalent_key === key);
  }
  const wanted = fieldName(factor), name = fieldName(typeof field === 'string' ? field : field.key);
  const generic = /^(?:temperature|temp|温度|duration|时长|保温时间|atmosphere|气氛)$/i.test(wanted);
  return (generic && factorKind(wanted) === factorKind(name)) || wanted === name ||
    (typeof field !== 'string' && Boolean(field.label && wanted === fieldName(field.label)));
}

function endpoint(label: string) {
  const s = clean(label);
  try {
    const parsed = requestedOverpotential(s);
    return parsed?.density ? 'η' + Number(parsed.density) : s;
  } catch { return s; }
}
function requested(row: InvestigationObservation, metric: string) {
  try {
    const request = requestedOverpotential(metric);
    if (!request) return endpoint(metric) === endpoint(row.endpoint);
    if (!['V', 'mV', 'uV'].includes(compact(row.unit ?? '')) || (request.reaction && reactionScope(row.context?.reaction ?? '') !== request.reaction)) return false;
    if (request.signedCurrent) {
      const current = protocolValue('current_density', row.context?.current_density ?? '');
      if (current !== Number(request.signedCurrent) + ' mA/cm²') return false;
    }
    const observed = requestedOverpotential(row.endpoint);
    return Boolean(observed && (!request.density || Number(request.density) === Number(observed.density)));
  } catch { return false; }
}
function sameRef(a: RecordReference | undefined, b: RecordReference) {
  return a?.paper_id === b.paper_id && a.version === b.version && a.revision === b.revision && a.verified_at === b.verified_at;
}

interface CitedValue {
  sample_id: string; source_id: string; page: number; table: string; raw_value: string; unit: string;
  uncertainty: InvestigationObservation['uncertainty']; quote: string; conflicts: Evidence[];
  context: Record<string, string>; evidence: Evidence[];
}
const measurementQuote = (row: InvestigationObservation) =>
  row.evidence?.find(q => q.source_id === row.source_id && q.page === row.page && q.quote?.trim())?.quote ?? '';
function cite(row: InvestigationObservation): CitedValue {
  return {
    sample_id: row.sample_id, source_id: row.source_id, page: row.page, table: row.table, raw_value: row.raw_value, unit: row.unit,
    uncertainty: row.uncertainty ?? null, quote: measurementQuote(row), context: row.context ?? {}, evidence: row.evidence ?? [], conflicts: row.conflicts ?? []
  };
}
function grounded(row: InvestigationObservation, ev: InvestigationEvidence) {
  return Number.isFinite(row.value) && reported(row.unit) && sameRef(row.record_ref, ev.record_ref) &&
    ev.sample_ids?.includes(row.sample_id) && ev.sources.some(s => s.id === row.source_id && s.pages_read > 0 &&
      s.record_digest_status !== 'unavailable' && s.evidence_pages?.includes(row.page)) && Boolean(measurementQuote(row));
}
export { sameRef as matchesEvidenceRevision, grounded as hasGroundedObservation, requested as observationMatchesMetric };

/** Join intersecting paper/DOI/digest identities, including bridges between otherwise different IDs. */
function sourceFamilies(steps: Step[]) {
  const parent = steps.map((_, n) => n), owner = new Map<string, number>();
  function root(n: number): number {
    while (parent[n] !== n) { parent[n] = parent[parent[n]]; n = parent[n]; }
    return n;
  }
  steps.forEach((step, n) => {
    const identities = ['paper:' + step.target.ref.paper_id];
    const doi = normalizeDoi(step.target.doi);
    if (doi) identities.push('doi:' + doi);
    for (const source of step.result?.evidence.sources ?? []) {
      if (source.sha256 && /^[a-f0-9]{64}$/i.test(source.sha256) && source.pages_read > 0) identities.push('sha:' + source.sha256.toLowerCase());
    }
    for (const key of identities) {
      const earlier = owner.get(key);
      if (earlier !== undefined) parent[root(n)] = root(earlier);
      else owner.set(key, n);
    }
  });
  const groups = new Map<number, Step[]>();
  steps.forEach((step, n) => { const id = root(n); const items = groups.get(id) ?? []; items.push(step); groups.set(id, items); });
  return [...groups.values()];
}

const aliases: Record<string, string> = {
  'specimen state': 'specimen_state', 'sample state': 'specimen_state', 'normalization basis': 'normalization_basis',
  'normalisation basis': 'normalization_basis', 'current normalization': 'normalization_basis', 'reference scale': 'reference_scale',
  'ir correction': 'ir_correction', 'ir compensation': 'ir_correction', 'scan rate': 'scan_rate', 'catalyst loading': 'loading',
  'current density': 'current_density', 'protocol id': 'protocol_id', 'measurement method': 'method',
};
function protocolValue(key: string, value: string): string {
  const s = clean(value), u = compact(s);
  if (key === 'protocol_id') {
    const doi = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?(10\.\d{4,9}\/\S+)$/i.exec(s);
    if (doi) return 'doi:' + doi[1].toLowerCase();
  }
  if (key === 'method' && /^(?:LSV|linear sweep voltammetry)$/i.test(s)) return 'LSV';
  if (key === 'reaction') {
    if (/^(?:oxygen evolution(?: reaction)?|析氧(?:反应)?)$/i.test(s)) return 'OER';
    if (/^(?:hydrogen evolution(?: reaction)?|析氢(?:反应)?)$/i.test(s)) return 'HER';
    return s.toUpperCase();
  }
  if (key === 'reference_scale' && /^(?:RHE|(?:vs\.? )?RHE|reversible hydrogen electrode)$/i.test(s)) return 'RHE';
  if (key === 'normalization_basis') {
    if (/^(?:geometric(?:al)?(?: electrode)? area|geometric|几何面积)$/i.test(s)) return 'geometric area';
    if (/^(?:ECSA|electrochemically active surface area|电化学活性面积)$/i.test(s)) return 'ECSA';
    if (/^(?:BET (?:specific |surface )?area|BET)$/i.test(s)) return 'BET area';
  }
  if (key === 'ir_correction') {
    if (/^(?:uncorrected|no (?:ir )?(?:correction|compensation)|0\s*%|未补偿)$/i.test(s)) return '0%';
    const percent = /^(?:iR(?:correction|compensation|corrected)[:(]?)?(\d+(?:\.\d+)?)%(?:\)|iR(?:correction|compensation|corrected))?$/i.exec(u);
    if (percent && Number(percent[1]) <= 100) return Number(percent[1]) + '%';
  }
  if (key === 'electrolyte') {
    const salt = /^(\d+(?:\.\d+)?)\s*(?:M|mol\/L)\s*(KOH|NaOH|H2SO4|Na2SO4)$/i.exec(s);
    if (salt && !/^\d+(?:\.\d+)?\s*m(?!ol)/.test(s)) return Number(salt[1]) + ' M ' + salt[2].toUpperCase();
  }
  if (key === 'current_density' || key === 'scan_rate' || key === 'loading') {
    const n = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(.+)$/.exec(u);
    if (n) {
      const scales: Record<string, [number, string]> = key === 'current_density'
        ? { 'mA/cm2': [1, 'mA/cm²'], 'mAcm-2': [1, 'mA/cm²'], 'A/m2': [.1, 'mA/cm²'], 'Am-2': [.1, 'mA/cm²'], 'A/cm2': [1000, 'mA/cm²'], 'Acm-2': [1000, 'mA/cm²'] }
        : key === 'scan_rate' ? { 'mV/s': [1, 'mV/s'], 'mVs-1': [1, 'mV/s'], 'V/s': [1000, 'mV/s'], 'Vs-1': [1000, 'mV/s'] }
          : { 'mg/cm2': [1, 'mg/cm²'], 'mgcm-2': [1, 'mg/cm²'], 'ug/cm2': [.001, 'mg/cm²'], 'ugcm-2': [.001, 'mg/cm²'] };
      const conversion = Object.hasOwn(scales, n[2]) ? scales[n[2]] : undefined;
      if (conversion) return round(Number(n[1]) * conversion[0]) + ' ' + conversion[1];
    }
  }
  return s;
}
function measurementProtocol(row: InvestigationObservation) {
  const values: Protocol = Object.create(null), issues: string[] = [];
  for (const [original, value] of Object.entries(row.context ?? {})) {
    let header = clean(original).replace(/^row:\s*/, '').replace(/_/g, ' ');
    const withUnit = /^(.*?)\s*[(\[]([^()[\]]+)[)\]]$/.exec(header);
    let measured = value;
    if (withUnit && /^(?:scan rate|current density|(?:catalyst )?loading)$/i.test(withUnit[1])) {
      header = withUnit[1];
      if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) measured = value.trim() + ' ' + withUnit[2];
    }
    const name = header.toLowerCase();
    const key = Object.hasOwn(aliases, name) ? aliases[name] : name.replace(/ /g, '_');
    const canonical = protocolValue(key, measured);
    if (!reported(canonical)) issues.push('测量条件缺失 ' + key);
    if (Object.hasOwn(values, key) && values[key] !== canonical) issues.push('同一行的测量条件冲突 ' + key);
    values[key] = canonical;
  }
  return { values, issues };
}
function diffKeys(a: Protocol, b: Protocol) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !Object.hasOwn(a, k) || !Object.hasOwn(b, k) || a[k] !== b[k]);
}
function crossProtocolGaps(p: Protocol, electrochemical: boolean) {
  const identified = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\/\S+|^(?:ISO|ASTM|IEC|DIN|GB\/T)\s*[-A-Z]?\s*\d[\d./:-]*/i.test(p.protocol_id ?? '');
  if (identified) return [];
  if (!electrochemical) return ['通用端点缺少两篇可共同识别的测量协议编号 protocol_id'];
  const needed = ['normalization_basis', 'reference_scale', 'ir_correction', 'loading'];
  if (/LSV|linear sweep|voltammetry|\bCV\b/i.test(p.method ?? '')) needed.push('scan_rate');
  const missing = needed.filter(k => !reported(p[k])).map(k => '跨文测量协议缺少 ' + k);
  if (reported(p.electrolyte)) {
    const concentration = /\d(?:\.\d+)?\s*(?:[mµμ]?M\b|mol\s*\/\s*L\b|mol\s*[· ]?\s*L\^?-1\b|wt\.?\s*%)/u.test(p.electrolyte);
    const solute = /\b(?:[A-Z][a-z]?\d*){2,}\b/u.test(p.electrolyte) || /hydroxide|sulfate|chloride|acid|氢氧化|硫酸|氯化/i.test(p.electrolyte);
    if (!concentration || !solute) missing.push('电解液不能同时确定成分与浓度 electrolyte');
  }
  if (reported(p.normalization_basis) && !['geometric area', 'ECSA', 'BET area'].includes(p.normalization_basis)) missing.push('电流所用面积基准不明确 normalization_basis');
  if (reported(p.reference_scale) && !/\b(?:RHE|SHE|NHE|SCE|Ag\/AgCl|Hg\/HgO)\b/i.test(p.reference_scale)) missing.push('电位参照体系不明确 reference_scale');
  if (reported(p.ir_correction) && !/^\d+(?:\.\d+)?%$/.test(p.ir_correction)) missing.push('iR 补偿比例未定量 ir_correction');
  if (reported(p.loading) && !/^\d+(?:\.\d+)? mg\/cm²$/.test(p.loading)) missing.push('负载量缺少可比较的单位 loading');
  if (needed.includes('scan_rate') && reported(p.scan_rate) && !/^\d+(?:\.\d+)? mV\/s$/.test(p.scan_rate)) missing.push('扫速缺少可比较的单位 scan_rate');
  return missing;
}

function measurement(row: InvestigationObservation) {
  const unit = compact(row.unit ?? '');
  const scale = new Map([['V', 1000], ['mV', 1], ['uV', .001]]).get(unit);
  return { unit: scale === undefined ? clean(row.unit ?? '') : 'mV', value: scale === undefined ? row.value : round(row.value * scale) };
}
function factorValues(field: FieldDifference) {
  const name = factorKind(fieldName(field.key));
  const inputs = [field.control.value, field.treatment.value];
  let values: (string | number)[], unit = '';
  if (name === 'temperature' || name === 'duration') {
    const numbers = inputs.map(raw => parseQuantity({ raw, value: raw, unit: null, status: 'reported', evidence: [], note: '' }, name));
    if (numbers.some(v => v?.kind !== 'single' || !Number.isFinite(v.single))) return null;
    values = numbers.map(v => round(v!.single!)); unit = name === 'temperature' ? '°C' : 's';
  } else if (name === 'atmosphere') {
    const gas = inputs.map(gasIdentity);
    if (gas.some(v => !v)) return null;
    values = gas as string[];
  } else {
    const numbers = inputs.map(v => /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([^\d\s]*)$/.exec(clean(v)));
    if (numbers.some(v => !v) || numbers[0]![2] !== numbers[1]![2]) return null;
    values = numbers.map(v => Number(v![1])); unit = numbers[0]![2];
  }
  if (values[0] === values[1]) return null;
  const reversed = values[0] > values[1];
  return { name, unit, from: reversed ? values[1] : values[0], to: reversed ? values[0] : values[1], reversed };
}

function gasIdentity(value: string) {
  const gases: Record<string, string> = {
    air: 'air', 空气: 'air', ar: 'argon', argon: 'argon', 氩气: 'argon',
    n2: 'nitrogen', nitrogen: 'nitrogen', 氮气: 'nitrogen', o2: 'oxygen', oxygen: 'oxygen', 氧气: 'oxygen', vacuum: 'vacuum', 真空: 'vacuum'
  };
  const gas = clean(value).toLowerCase();
  return Object.hasOwn(gases, gas) ? gases[gas] : null;
}
function heldConditions(pair: InvestigationContrast, varied: FieldDifference, stage: string) {
  const values: Protocol = Object.create(null), gaps: string[] = [];
  const thermal = /^(?:calcination|annealing|sintering|pyrolysis|carbonization|烧结|热解|碳化)$/i.test(stage);
  const focused = factorKind(fieldName(varied.key));
  const labels: Record<string, string> = { temperature: '恒定温度', duration: '恒定保温时长', atmosphere: '恒定气氛' };
  for (const f of pair.held_constant) {
    const name = fieldName(f.key), kind = factorKind(name);
    const op = f.operation;
    const stageSpecific = reported(op) ? Boolean(stage) && stageKey(op) === stage : /(?:treatment|calcination|anneal|sinter|pyroly|carboniz|煅烧|退火|烧结|热解|碳化|保温)/i.test(name)
      || (f.field_path.includes('.conditions.') && varied.control.field_path.includes('.conditions.') &&
        f.field_path.split('.conditions.')[0] === varied.control.field_path.split('.conditions.')[0]);
    const key = stageSpecific && Object.hasOwn(labels, kind) ? labels[kind] : '其他恒定制备字段 ' + f.key;
    if (!f.comparable || f.status !== 'reported' || !reported(f.value)) { gaps.push('无法确认已列制备共条件 ' + name); continue; }
    let value: string | null = clean(f.value);
    if (kind === 'temperature' || kind === 'duration') {
      const p = parseQuantity({ raw: f.value, value: f.value, unit: null, status: 'reported', evidence: [], note: '' }, kind);
      if (p?.kind === 'single' && Number.isFinite(p.single)) value = round(p.single!) + (kind === 'temperature' ? ' °C' : ' s');
      else if (stageSpecific) value = null;
    } else if (kind === 'atmosphere') value = gasIdentity(f.value) ?? (stageSpecific ? null : clean(f.value));
    if (!value || (Object.hasOwn(values, key) && values[key] !== value)) gaps.push(key + ' 的取值或归属不明确');
    else values[key] = value;
  }
  if (thermal && Object.hasOwn(labels, focused)) {
    for (const [kind, key] of Object.entries(labels)) {
      if (kind !== focused && !Object.hasOwn(values, key)) gaps.push('跨文热处理对照缺少对应工序的' + key);
    }
  }
  return { values, gaps };
}

function scopeOf(target: PaperTarget, sample: string, row?: InvestigationObservation): SampleScope {
  const metadata = target.synthesis_samples?.[sample];
  return { material: metadata?.material ?? '', specimen_state: row?.context?.specimen_state ?? metadata?.specimen_state ?? '', factor_stage: metadata?.factor_stage };
}
/** Share the phase reader's ratio comparison for frozen targets that retain source formula strings. */
function materialClasses(preferred?: string) {
  const representatives: NonNullable<ReturnType<typeof prepareTargetFormula>>[] = [], cache = new Map<string,string>();
  function key(value: string) {
    if (!reported(value)) return '';
    const previous = cache.get(value);
    if (previous !== undefined) return previous;
    let current;
    try { current = prepareTargetFormula(value); } catch { current = undefined; }
    const match = current ? representatives.find(prior => sameRatio(prior,current!)) : undefined;
    if (current && !match) representatives.push(current);
    const name = match?.text ?? current?.text ?? '';
    cache.set(value,name);
    return name;
  }
  if (preferred) key(preferred);
  return key;
}
function stageKey(value: string | undefined) {
  if (!reported(value)) return '';
  const stage = clean(value!).toLowerCase();
  const operations = [
    ['calcination', /\bcalcin(?:ation|ed?|ing)\b|煅烧/], ['carbonization', /\bcarboni[sz](?:ation|ed?|ing)\b|碳化/],
    ['annealing', /\banneal(?:ed|ing)?\b|退火/], ['drying', /\b(?:dry|dried|drying)\b|干燥/],
    ['sintering', /\bsinter(?:ed|ing)?\b|烧结/], ['pyrolysis', /\bpyroly(?:sis|[sz]ed?)\b|热解/],
    ['hydrothermal', /\bhydrothermal\b|水热/], ['solvothermal', /\bsolvothermal\b|溶剂热/],
    ['precipitation', /\b(?:co[- ]?)?precipitat(?:ion|ed)\b|沉淀/], ['electrodeposition', /\belectrodeposit(?:ion|ed)\b|电沉积/],
    ['ball milling', /\bball[- ]mill(?:ed|ing)?\b|球磨/], ['sol-gel', /\bsol[- ]gel\b|溶胶凝胶/],
  ] as const;
  const found = operations.filter(([, pat]) => pat.test(stage));
  return found.length === 1 ? found[0][0] : '';
}
export interface StudyEffect {
  study_id: string; step_id: string; paper_id: string; record_ref: RecordReference; control: string; treatment: string; endpoint: string;
  factor: string | null; factor_values: ReturnType<typeof factorValues>; reported_delta: number | null; unit: string | null;
  factor_fields: FieldDifference | null;
  oriented_delta: number | null; direction: OutcomeDirection | null; controlled: boolean; citations: CitedValue[];
  within_reasons: string[]; cross_study_reasons: string[];
}
interface AlignedEffect { effect: StudyEffect; signature: Protocol }

function analyzePair(step: Step, family: string, pair: InvestigationContrast, metric: string, factor: string | undefined, stale: string[],
  materialKey: (formula: string) => string) {
  const ev = step.result!.evidence, end = endpoint(pair.metric_label);
  const matches = [pair.control, pair.treatment].map(id => ev.observations.filter(r => r.sample_id === id && endpoint(r.endpoint) === end));
  const [a, b] = matches.map(rs => rs.length === 1 ? rs[0] : undefined);
  const reasons = [...stale], cross: string[] = [];
  if (!a || !b || pair.control === pair.treatment) reasons.push('两种不同样品各需一条对应端点的原文数值；缺行或多行需复核');
  const rows = matches.flat();
  if (rows.some(r => !sameRef(r.record_ref, ev.record_ref))) reasons.push('观察绑定的论文修订与本步骤不符');
  if (rows.some(r => !grounded(r, ev))) reasons.push('观察缺少绑定样品、读过的来源页、有效修订、单位或数值引文');
  if (rows.some(r => !requested(r, metric))) reasons.push('原文端点或反应与课题所问指标不符');
  if (rows.some(r => r.conflicts?.length)) reasons.push('同一样品端点有表格与正文引文冲突');
  if (pair.confounded || pair.varied.length !== 1) reasons.push('已报告的制备变量未形成唯一改变，存在混杂或没有变量改变');
  if (pair.unreported.length) reasons.push('制备字段未报告 ' + [...new Set(pair.unreported.map(f => f.label))].join('、'));
  if (pair.not_aligned.length) reasons.push('制备字段或工序未对齐 ' + [...new Set(pair.not_aligned.map(f => f.label))].join('、'));
  const field = pair.varied.length === 1 ? pair.varied[0] : undefined;
  if (field && (!field.control.comparable || !field.treatment.comparable || field.control.status !== 'reported' || field.treatment.status !== 'reported')) {
    reasons.push('制备变量的两个取值须有原文报告');
  }
  if (factor && (!field || !matchesStudyFactor(factor, field))) reasons.push('未得到指定变量 ' + factor + ' 的单因素对照');
  const x = a ? measurement(a) : null, y = b ? measurement(b) : null;
  const sameUnit = Boolean(x && y && x.unit === y.unit);
  const raw = sameUnit ? round(y!.value - x!.value) : null;
  if (a && b && !sameUnit) reasons.push('报告单位不同且没有定义可靠换算');
  if (a && b && (a.source_id !== b.source_id || a.page !== b.page || a.table !== b.table)) reasons.push('两条原始数值来自不同表格或来源，协议未绑定');
  const converted = Boolean(a && b && a.unit !== b.unit && sameUnit);
  if ((!pair.comparable || pair.assessment.status !== 'single_variable_contrast') && !(converted && pair.assessment.status === 'measurement_not_comparable')) {
    reasons.push('原文对照评估 ' + pair.assessment.explanation);
  }
  const p = a ? measurementProtocol(a) : { values: {}, issues: [] }, q = b ? measurementProtocol(b) : { values: {}, issues: [] };
  reasons.push(...p.issues, ...q.issues);
  const differing = diffKeys(p.values, q.values);
  if (differing.length) reasons.push('论文内两行的测量协议有缺失或不一致 ' + differing.join('、'));
  const electrochemical = /^η\d/.test(end) || /overpotential|过电位/i.test(end);
  const required = electrochemical ? ['reaction', 'method', 'electrolyte', 'current_density'] : ['method'];
  for (const key of required) if (!reported(p.values[key]) || !reported(q.values[key])) reasons.push('论文内测量协议缺少 ' + key);
  if (!electrochemical && Object.keys(p.values).filter(k => k !== 'method').length === 0) reasons.push('仅有方法名称，缺测量条件');
  if (electrochemical) {
    const expected = /^η([\d.]+)$/.exec(end);
    if ((x && x.unit !== 'mV') || (y && y.unit !== 'mV')) reasons.push('过电位需要可换算的电压单位');
    if (!/^(?:OER|HER)$/.test(p.values.reaction ?? '')) reasons.push('不能唯一确定该端点对应的电化学反应');
    const measured = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)) mA\/cm²$/.exec(p.values.current_density ?? '');
    if (!expected || !measured || Math.abs(Number(measured[1])) !== Number(expected[1])) {
      reasons.push('具体端点与明确的目标电流密度无法对应');
    }
  }
  const scopes = [scopeOf(step.target, pair.control, a), scopeOf(step.target, pair.treatment, b)];
  const preparationField = field && ['temperature', 'duration', 'atmosphere'].includes(factorKind(fieldName(field.key)));
  const materials = scopes.map(s => materialKey(s.material)), states = scopes.map(s => clean(s.specimen_state));
  if (preparationField && materials.every(Boolean) && materials[0] !== materials[1]) reasons.push('样品组成同时改变');
  if (states.every(reported) && states[0] !== states[1]) reasons.push('两行测量的样品状态不同');
  const orientation = field ? factorValues(field) : null;
  const controlled = reasons.length === 0 && raw !== null && Number.isFinite(raw);
  const oriented = controlled && orientation ? round(orientation.reversed ? -raw! : raw!) : null;
  const effect: StudyEffect = {
    study_id: family, step_id: step.id, paper_id: ev.paper_id, record_ref: ev.record_ref, control: pair.control, treatment: pair.treatment,
    endpoint: end, factor: field ? factorKind(fieldName(field.key)) : null, factor_fields: field ?? null, factor_values: orientation, reported_delta: raw,
    unit: sameUnit ? x!.unit : null, oriented_delta: oriented, direction: oriented === null ? null : oriented > 0 ? 'increase' : oriented < 0 ? 'decrease' : 'same_reported_value',
    citations: rows.map(cite), controlled, within_reasons: [...new Set(reasons)], cross_study_reasons: cross,
  };
  if (!controlled) { cross.push('须先解决以上论文内对照问题'); return { effect, signature: null }; }
  if (!orientation) cross.push('因素取值、顺序或单位不明确，无法统一对照方向');
  if (!materials.every(Boolean)) cross.push('未确认两种样品的明确组成');
  if (!states.every(reported)) cross.push('缺少可核对的样品状态');
  const stages = scopes.map((s, i) => {
    const bound = i === 0 ? field?.control : field?.treatment;
    return stageKey(reported(bound?.operation) ? bound!.operation : s.factor_stage);
  });
  if (preparationField && (!stages.every(Boolean) || stages[0] !== stages[1])) cross.push('缺少一致且有依据的因素工序');
  const held = field ? heldConditions(pair, field, stages[0]) : { values: {}, gaps: [] };
  cross.push(...held.gaps);
  cross.push(...crossProtocolGaps(p.values, electrochemical));
  if (/^(?:a\.?u\.?|arbitrary units?|任意单位)$/i.test(effect.unit ?? '')) cross.push('任意单位缺少跨来源标定');
  if (cross.length || !orientation) return { effect, signature: null };
  const inOrder = <T>(items: T[]) => orientation.reversed ? [...items].reverse() : items;
  const signature: Protocol = {
    ...p.values, ...held.values, '具体端点': end, '结果单位': effect.unit!, '材料组成': JSON.stringify(inOrder(materials)),
    '样品状态': JSON.stringify(inOrder(states)), '因素': orientation.name, '因素工序': JSON.stringify(inOrder(stages)),
    '因素取值': JSON.stringify([orientation.from, orientation.to, orientation.unit])
  };
  return { effect, signature };
}

interface SourceSummary {
  id: string; paper_ids: string[]; step_ids: string[]; dois: string[]; searched: boolean; numeric: boolean; controlled: boolean; reasons: string[];
  origins: { step_id: string; record_ref: RecordReference; doi: string | null; source_sha256: string[] }[];
}
interface AlignmentGroup {
  signature: Protocol; study_ids: string[];
  directions: Record<OutcomeDirection | 'mixed', string[]>;
}
function align(effects: AlignedEffect[]) {
  const strata = new Map<string, AlignedEffect[]>();
  for (const entry of effects) {
    const key = JSON.stringify(Object.entries(entry.signature).sort(([a], [b]) => a.localeCompare(b)));
    const stratum = strata.get(key) ?? []; stratum.push(entry); strata.set(key, stratum);
  }
  const groups: AlignmentGroup[] = [];
  const first = effects[0], alternate = effects.find(e => e.effect.study_id !== first?.effect.study_id);
  for (const list of strata.values()) {
    const byStudy = new Map<string, Set<OutcomeDirection>>();
    for (const { effect } of list) {
      const directions = byStudy.get(effect.study_id) ?? new Set<OutcomeDirection>();
      directions.add(effect.direction!); byStudy.set(effect.study_id, directions);
    }
    if (byStudy.size === 1) {
      const source = list[0].effect.study_id;
      const other = source === first?.effect.study_id ? alternate : first;
      for (const { effect } of list) effect.cross_study_reasons.push(other
        ? '与另一来源 ' + other.effect.study_id + ' 未对齐的字段 ' + diffKeys(list[0].signature, other.signature).join('、')
        : '目前没有另一来源具备这些全部可比条件');
      continue;
    }
    const directions: AlignmentGroup['directions'] = { increase: [], decrease: [], same_reported_value: [], mixed: [] };
    for (const [id, signs] of byStudy) directions[signs.size === 1 ? [...signs][0] : 'mixed'].push(id);
    groups.push({ signature: list[0].signature, study_ids: [...byStudy.keys()], directions });
  }
  return groups;
}

/**
 * Compare source-bound contrasts in a frozen investigation. Each protocol stratum has
 * at most one direction vote per source family and can retain opposing reports.
 */
export function synthesizeInvestigation(state: Investigation) {
  const { factor, min_studies = 1 } = state;
  if (!Number.isSafeInteger(min_studies) || min_studies < 1) throw new Error('min_studies 必须为正整数');
  const studies: SourceSummary[] = [], contrasts: StudyEffect[] = [], ready: AlignedEffect[] = [];
  const materialKey = materialClasses(state.formula);
  for (const steps of sourceFamilies(state.steps)) {
    const summary: SourceSummary = {
      id: steps[0].target.ref.paper_id, paper_ids: [...new Set(steps.map(s => s.target.ref.paper_id))],
      step_ids: [...new Set(steps.map(s => s.id))], dois: [...new Set(steps.map(s => normalizeDoi(s.target.doi)).filter((d): d is string => d !== null))],
      origins: steps.map(s => ({
        step_id: s.id, record_ref: s.target.ref, doi: normalizeDoi(s.target.doi), source_sha256: (s.result?.evidence.sources ?? [])
          .flatMap(source => source.pages_read > 0 && source.sha256 && /^[a-f0-9]{64}$/i.test(source.sha256) ? [source.sha256.toLowerCase()] : [])
      })),
      searched: false, numeric: false, controlled: false, reasons: []
    };
    const seen = new Set<string>();
    for (const [i, step] of steps.entries()) {
      const ev = step.result?.evidence, ref = step.target.ref;
      if (!ev) { summary.reasons.push(step.source_error?.reason ?? '步骤尚未完成原文取证'); continue; }
      summary.searched ||= ev.sources.some(s => s.pages_read > 0 && s.record_digest_status !== 'unavailable');
      if (ev.sources.some(s => s.pages_read > 0 && s.record_digest_status === 'legacy_unpinned')) {
        summary.reasons.push('历史修订未存原件摘要，此次原文证据只绑定本次读取的文件');
      }
      const stale: string[] = [];
      if (ev.paper_id !== ref.paper_id || !sameRef(ev.record_ref, ref)) stale.push('取证结果与冻结的论文修订不符');
      if (steps.some(s => s.target.ref.paper_id === ref.paper_id && s.target.ref.version === ref.version && s.target.ref.revision > ref.revision) ||
        steps.slice(i + 1).some(s => s.source_error && sameRef(s.target.ref, ref))) stale.push('本课题后来读到更新修订或记录了该冻结修订失效');
      summary.reasons.push(...stale, ...ev.gaps);
      if (!stale.length) summary.numeric ||= ev.observations.some(row => requested(row, state.metric) && grounded(row, ev));
      if (!ev.contrasts.length) summary.reasons.push('这次取证没有生成样品对照');
      for (const pair of ev.contrasts) {
        const { effect, signature } = analyzePair(step, summary.id, pair, state.metric, factor, stale, materialKey);
        const rowKeys = effect.citations.map(c => [c.sample_id, c.source_id, c.page, c.table, c.raw_value, c.unit, c.context, c.conflicts]);
        const key = JSON.stringify([effect.paper_id, effect.record_ref, effect.control, effect.treatment, effect.endpoint, rowKeys,
        effect.within_reasons, signature, effect.cross_study_reasons]);
        if (seen.has(key)) continue;
        seen.add(key); contrasts.push(effect); summary.controlled ||= effect.controlled;
        if (signature) ready.push({ effect, signature });
      }
    }
    summary.reasons = [...new Set(summary.reasons)];
    studies.push(summary);
  }
  const alignment_groups = align(ready);
  const counts = {
    searched_studies: studies.filter(s => s.searched).length, numeric_studies: studies.filter(s => s.numeric).length,
    controlled_studies: studies.filter(s => s.controlled).length, aligned_studies: alignment_groups.reduce((max, g) => Math.max(max, g.study_ids.length), 0)
  };
  const status = counts.aligned_studies ? 'cross_study_aligned' : counts.controlled_studies ? 'within_study_only' :
    counts.numeric_studies ? 'no_controlled_contrast' : counts.searched_studies ? 'no_numeric_evidence' : 'no_sources';
  return {
    factor: factor ?? null, min_studies, status, target_met: min_studies === 1 ? counts.controlled_studies >= 1 : counts.aligned_studies >= min_studies,
    counts, studies, contrasts, alignment_groups, limitations: [
      '来源数按论文标识、DOI 和已读取原件的摘要去重。不同来源的实验批次独立性须另行核实。',
      '方向以分组中列明的因素起点到终点为准，描述报告中心值。相同报告值保留原表精度，显著性与机制另需相应证据。',
    ]
  };
}
