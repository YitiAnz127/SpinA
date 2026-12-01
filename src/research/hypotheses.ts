import type { Hypothesis, ResearchStore } from './store.ts';
import { newId, nowIso } from './contracts.ts';

/**
 * F5: competing hypotheses and discriminating observations.
 *
 * Generation is a model role; this module validates the structure and performs the
 * deterministic discrimination test. A hypothesis without a falsifier is rejected.
 */

export interface HypothesisInput {
  hypothesis_id?: string;
  task_id?: string;
  statement: string;
  explains: string[];
  assumptions?: string[];
  predicts: { observable: string; expected: string }[];
  falsifiers: { observation: string; outcome: string }[];
  support?: string[];
  counter?: string[];
}

const clean = (value: unknown) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

export function validateHypothesis(input: HypothesisInput): Hypothesis {
  if (!input || typeof input !== 'object') throw new Error('hypothesis 必须是对象');
  const statement = clean(input.statement);
  if (!statement) throw new Error('hypothesis.statement 不能为空');
  const explains = (input.explains ?? []).map(clean).filter(Boolean);
  if (!explains.length) throw new Error('hypothesis 需要说明它试图解释的观察');
  const predicts = (input.predicts ?? []).map(item => ({ observable: clean(item.observable), expected: clean(item.expected) }))
    .filter(item => item.observable && item.expected);
  if (!predicts.length) throw new Error('hypothesis 需要至少一个“可观测量 → 预期”的预测，否则无法参与区分');
  const falsifiers = (input.falsifiers ?? []).map(item => ({ observation: clean(item.observation), outcome: clean(item.outcome) }))
    .filter(item => item.observation && item.outcome);
  if (!falsifiers.length) throw new Error('hypothesis 至少需要一个可反驳条件；不可证伪的泛化解释不予登记');
  return {
    hypothesis_id: input.hypothesis_id?.trim() || newId('hyp'),
    task_id: input.task_id?.trim() || undefined,
    statement, explains, assumptions: (input.assumptions ?? []).map(clean).filter(Boolean),
    predicts, falsifiers,
    support: (input.support ?? []).map(clean).filter(Boolean),
    counter: (input.counter ?? []).map(clean).filter(Boolean),
    created_at: nowIso(),
  };
}

export function ingestHypotheses(store: ResearchStore, inputs: HypothesisInput[]): Hypothesis[] {
  if (!Array.isArray(inputs) || !inputs.length) throw new Error('没有要登记的假设');
  const hypotheses = inputs.map(validateHypothesis);
  if (new Set(hypotheses.map(item => item.hypothesis_id)).size !== hypotheses.length) throw new Error('hypothesis_id 重复');
  for (const hypothesis of hypotheses) store.addHypothesis(hypothesis);
  return hypotheses;
}

export interface ObservableComparison {
  observable: string;
  expected_a: string | null;
  expected_b: string | null;
  discriminating: boolean;
  relation: 'opposed' | 'equivalent' | 'unresolved' | 'not_shared';
}

export interface HypothesisPair {
  a: string;
  b: string;
  observables: ObservableComparison[];
  discriminating: string[];
  verdict: 'discriminating' | 'same_expectation' | 'no_shared_observable' | 'unresolved_expectation';
  explanation: string;
}

export interface DiscriminationResult {
  pairs: HypothesisPair[];
  per_hypothesis: { hypothesis_id: string; falsifiers: string[]; missing_information: string[] }[];
  unresolved: string[];
  provenance: 'derived_analysis';
}

// Preserve case in chemical and sample identifiers (CO vs Co) and unit symbols (mV).
export const observableKey = (value: string) => clean(value).replace(/[A-Za-z][A-Za-z0-9]*/g, token =>
  /^(?:[A-Z][a-z]?\d*)+$/.test(token) || /[a-z][A-Z]|\d/.test(token) ? token : token.toLowerCase());

const outcomeVocabulary = [
  ['change', 'up', /^(?:increase[sd]?|higher|larger|rises?|上升|增加|升高|提高|更高)$/],
  ['change', 'down', /^(?:decrease[sd]?|lower|smaller|falls?|下降|减少|降低|更低)$/],
  ['change', 'flat', /^(?:no (?:change|difference)|unchanged|same|不变|无变化|无差异|相同)$/],
  ['sign', 'positive', /^(?:positive|正值)$/], ['sign', 'negative', /^(?:negative|负值)$/],
  ['presence', 'present', /^(?:present|exists|存在)$/], ['presence', 'absent', /^(?:absent|不存在)$/],
  ['detection', 'detected', /^(?:detected|检出)$/], ['detection', 'undetected', /^(?:undetected|not detected|未检出)$/],
] as const;

export function categoricalOutcome(value: string) {
  const scoped = /^(.+?)\s+(?:for|in)\s+(?:the\s+)?([\p{L}\d_.-]+(?: (?:sample|group|phase))?)$/iu.exec(value);
  const phrase = (scoped?.[1] ?? value).toLowerCase();
  const match = outcomeVocabulary.find(([, , pattern]) => pattern.test(phrase));
  return match ? { axis: match[0], outcome: match[1], scope: scoped?.[2] ?? '' } : null;
}

function predictionsByObservable(hypothesis: Hypothesis) {
  const groups = new Map<string, { observable: string; expected: Set<string> }>();
  for (const prediction of hypothesis.predicts) {
    const name = observableKey(prediction.observable);
    const group = groups.get(name) ?? { observable: prediction.observable, expected: new Set<string>() };
    group.expected.add(clean(prediction.expected));
    groups.set(name, group);
  }
  return groups;
}

function compareExpected(a: string[], b: string[]): ObservableComparison['relation'] {
  if (!a.length || !b.length) return 'not_shared';
  if (a.length !== 1 || b.length !== 1) return 'unresolved';
  if (a[0] === b[0]) return 'equivalent';
  const left = categoricalOutcome(a[0]), right = categoricalOutcome(b[0]);
  if (!left || !right || left.axis !== right.axis) return 'unresolved';
  // An unqualified "no difference" covers the two groups of the shared observable.
  // For direction against direction, both predictions must name the same reference.
  if (left.scope !== right.scope && !(left.outcome === 'flat' && !left.scope) &&
      !(right.outcome === 'flat' && !right.scope)) return 'unresolved';
  return left.outcome === right.outcome ? 'equivalent' : 'opposed';
}

/** A difference in wording alone cannot establish an experimentally discriminating observation. */
export function identifyDiscriminatingObservations(hypotheses: Hypothesis[]): DiscriminationResult {
  if (hypotheses.length < 2) throw new Error('区分性观察至少需要两条竞争假设');
  const pairs: HypothesisPair[] = [];
  const grouped = hypotheses.map(predictionsByObservable);
  for (let i = 0; i < hypotheses.length; i++) {
    for (let j = i + 1; j < hypotheses.length; j++) {
      const a = hypotheses[i], b = hypotheses[j];
      const left = grouped[i], right = grouped[j];
      const observableNames = new Set([...left.keys(), ...right.keys()]);
      const observables: ObservableComparison[] = [...observableNames].map(name => {
        const one = left.get(name), two = right.get(name);
        const predictionsA = one ? [...one.expected] : [], predictionsB = two ? [...two.expected] : [];
        const relation = compareExpected(predictionsA, predictionsB);
        return {
          observable: one?.observable ?? two!.observable,
          expected_a: predictionsA.join(' / ') || null, expected_b: predictionsB.join(' / ') || null,
          relation, discriminating: relation === 'opposed',
        };
      });
      const discriminating = observables.filter(item => item.discriminating).map(item => item.observable);
      const both = observables.filter(item => item.expected_a && item.expected_b);
      const verdict: HypothesisPair['verdict'] = discriminating.length ? 'discriminating'
        : observables.some(item => item.relation === 'unresolved') ? 'unresolved_expectation'
        : both.length ? 'same_expectation' : 'no_shared_observable';
      pairs.push({
        a: a.hypothesis_id, b: b.hypothesis_id, observables, discriminating, verdict,
        explanation: verdict === 'discriminating'
          ? `可用「${discriminating.join('、')}」区分：两条假设对该观察量的预期不同。`
          : verdict === 'same_expectation'
            ? '两条假设对共同观察量的预期相同，这些观察不能区分它们。'
            : verdict === 'unresolved_expectation'
              ? '共同观察量的预测措辞、参照对象或多重预期尚不能确定为互斥；请明确同一比较中的方向。'
            : '两条假设没有对同一观察量给出预期；现有信息不能区分。',
      });
    }
  }
  const unresolved = pairs.flatMap(pair => {
    const unclear = pair.observables.filter(item => item.relation === 'unresolved').map(item => item.observable);
    return unclear.length ? [pair.a + ' / ' + pair.b + ' 的预测需要明确参照对象和互斥结果：' + unclear.join('、')] : [];
  });
  if (!pairs.some(pair => pair.verdict === 'discriminating')) unresolved.unshift('现有假设之间没有可区分观察；允许输出“现有信息不能区分”，不能升级为已证明。');
  return {
    pairs,
    per_hypothesis: hypotheses.map(hypothesis => ({
      hypothesis_id: hypothesis.hypothesis_id,
      falsifiers: hypothesis.falsifiers.map(item => `若${item.observation}为${item.outcome}，则该假设被削弱或否定`),
      missing_information: hypothesis.predicts.filter(item => !item.expected).map(item => item.observable),
    })),
    unresolved,
    provenance: 'derived_analysis',
  };
}
