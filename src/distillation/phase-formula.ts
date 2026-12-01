import { Type } from 'typebox';
import { normalizeFormulaText, parseFormula } from '../research/materials.ts';
import type { Draft, Evidence } from './schema.ts';
import type { PublishedRecord } from './store.ts';

type Sample = Draft['samples'][number];
export const TargetFormulaSchema = Type.String({
  minLength: 1, maxLength: 180,
  description: '单个目标尖晶石相的固定化学式，如 NiCo2O4；保留元素大小写，可用下标。按全部元素计量比核对。',
});

function fixedFormula(value: string) {
  if (value.length > 180 || /[~≈∼±]/u.test(value)) return null;
  const normalized = normalizeFormulaText(value);
  // A sum of compounds/solvates can have the same total atom counts as a single phase.
  // Symbolic coefficients and uncertain notation are not exact compositions.
  if (!/^[a-zA-Z0-9._{}()]+$/.test(normalized) ||
      /[{}]/.test(normalized.replace(/_?\{\d+(?:\.\d+)?\}/g, ''))) return null;
  const parsed = parseFormula(value);
  if (parsed.status !== 'fixed' || !parsed.metals.length || parsed.hydrate) return null;
  const counts = new Map(parsed.terms.map(t => [t.element, t.linear.constant]));
  if ([...counts.values()].some(n => !Number.isFinite(n) || n <= 0)) return null;
  return { text: value.trim(), metals: parsed.metals, counts };
}
type Fixed = NonNullable<ReturnType<typeof fixedFormula>>;

export function prepareTargetFormula(input: string | undefined, metals: readonly string[] = [], match?: string): Fixed | undefined {
  if (input === undefined) return;
  const fixed = typeof input === 'string' && fixedFormula(input);
  if (!fixed) throw new Error('formula 需要一个元素大小写正确、计量为正且固定的单相化学式，如 NiCo2O4。');
  if (match === 'superset' && !metals.length) throw new Error('superset 需要另行指定金属集合；单独的 formula 始终按确定计量检索。');
  return fixed;
}

export function sameRatio(a: Fixed, b: Fixed): boolean {
  if (a.counts.size !== b.counts.size) return false;
  const pivot = a.counts.keys().next().value!;
  const left = a.counts.get(pivot)!, right = b.counts.get(pivot);
  if (!right) return false;
  return [...a.counts].every(([element, n]) => {
    const m = b.counts.get(element);
    if (!m) return false;
    const x = n / left, y = m / right;
    return Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0 &&
      Math.abs(x - y) <= 16 * Number.EPSILON * Math.max(x, y);
  });
}

export interface TargetPhaseHit {
  phase_id: string;
  formula: string;
  field_path: string;
  evidence: Evidence[];
  source_pages: { source_id: string; page: number; kind: 'body' | 'si'; path: string; record_sha256: string | null }[];
  other_phases: { phase_id: string; role: Sample['phases'][number]['role']; formula: string | null }[];
}

/** Resolve only the indexed phase of the specified sample. A support formula or a nominal
 * sample label cannot fill a missing phase formula. Retain the other phases as context. */
export function matchTargetPhase(sample: Sample, phaseId: string, target: Fixed, sources: PublishedRecord['sources']): TargetPhaseHit | undefined {
  const [phase, duplicate] = sample.phases.filter(p => p.local_id === phaseId);
  if (!phase || duplicate || phase.role !== 'target_spinel' || phase.formula.status !== 'reported') return;
  const fact = phase.formula;
  if (fact.value !== null && typeof fact.value !== 'string') return;
  const names = [...new Set([fact.raw, fact.value].filter((x): x is string => typeof x === 'string' && !!x.trim()))];
  if (!names.length || !names.every(name => {
    const candidate = fixedFormula(name);
    return candidate && sameRatio(target, candidate);
  })) return;
  const pages = new Map<string, TargetPhaseHit['source_pages'][number]>();
  for (const e of fact.evidence) {
    const source = sources.find(s => s.id === e.source_id);
    if (source && Number.isInteger(e.page) && e.page >= 1 && e.page <= source.page_count) pages.set(`${source.id}:${e.page}`,
      { source_id: source.id, page: e.page, kind: source.kind, path: source.path, record_sha256: source.sha256 ?? null });
  }
  return { phase_id: phaseId, formula: names[0], field_path: `samples.${sample.local_id}.phases.${phaseId}.formula`,
    evidence: fact.evidence, source_pages: [...pages.values()], other_phases: sample.phases.filter(p => p !== phase).map(p => ({
      phase_id: p.local_id, role: p.role,
      formula: p.formula.status === 'reported' ? p.formula.raw ?? (typeof p.formula.value === 'string' ? p.formula.value : null) : null,
    })) };
}

export function filterTargetPhases<T extends { phase_local_id: string }>(sample: Sample, entries: T[], sources: PublishedRecord['sources'], target?: Fixed) {
  if (!target) return { entries, matched_phases: undefined };
  const matches = new Map<string, TargetPhaseHit>();
  for (const id of new Set(entries.map(e => e.phase_local_id))) {
    const phase = matchTargetPhase(sample, id, target, sources);
    if (phase) matches.set(id, phase);
  }
  return { entries: entries.filter(e => matches.has(e.phase_local_id)), matched_phases: [...matches.values()] };
}
