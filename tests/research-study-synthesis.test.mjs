import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesStudyFactor, synthesizeInvestigation } from '../src/research/study-synthesis.ts';

const protocol = {
  reaction: 'OER', method: 'LSV', electrolyte: '1 M KOH', current_density: '10 mA cm^-2',
  normalization_basis: 'geometric area', reference_scale: 'RHE', ir_correction: '85%', loading: '0.20 mg cm^-2', scan_rate: '5 mV s^-1',
};
function step(id, { temps = ['300 °C', '400 °C'], values = [420, 460], units = ['mV', 'mV'], context = protocol,
  doi = '10.5555/' + id, digest = id.charCodeAt(0).toString(16).padStart(64, '0'), revision = 1,
  endpoint = 'η10', material = 'NiCo2O4', specimen = 'as-prepared powder', stage = 'calcination', factor = 'treatment_temperature',
} = {}) {
  const ref = { paper_id: id, version: 'verified', revision, verified_at: 't' + revision };
  const target = {
    ref, samples: ['A', 'B'], doi, synthesis_samples: Object.fromEntries(['A', 'B'].map(s =>
      [s, { material, specimen_state: specimen, factor_stage: stage }]))
  };
  const observations = ['A', 'B'].map((sample_id, i) => ({
    sample_id, metric_label: endpoint, endpoint, raw_value: String(values[i]), value: values[i], unit: units[i],
    uncertainty: null, context: { ...context }, record_ref: ref, source_id: 'body', page: 4, table: 'Table 1',
    evidence: [{ source_id: 'body', page: 4, quote: sample_id + ' ' + values[i], location: 'Table 1', basis: 'page_text' }], conflicts: [],
  }));
  const cond = (s, i) => ({
    key: 'variable:' + factor, label: factor, sample_id: s, field_path: 'samples.' + s + '.variables.' + factor,
    value: temps[i], status: 'reported', comparable: true
  });
  const varied = { key: 'variable:' + factor, label: factor, control: cond('A', 0), treatment: cond('B', 1) };
  const held = [['treatment_duration', '4 h'], factor === 'atmosphere' ? ['treatment_temperature', '600 °C'] : ['treatment_atmosphere', 'air']]
    .map(([name, value]) => ({ key: 'variable:' + name, label: name, value, status: 'reported', comparable: true, sample_id: 'A', field_path: 'samples.A.variables.' + name }));
  const contrast = {
    control: 'A', treatment: 'B', metric_label: endpoint, varied: [varied], held_constant: held, unreported: [], not_aligned: [],
    comparable: true, confounded: false, raw_delta: values[1] - values[0], delta: values[1] - values[0], unit: units[0],
    assessment: { status: 'single_variable_contrast', explanation: '单一变量' }
  };
  const evidence = {
    paper_id: id, record_ref: ref, metric: endpoint, sample_ids: ['A', 'B'], observations, contrasts: [contrast],
    sources: [{ id: 'body', kind: 'body', sha256: digest, pages_read: 5, evidence_pages: [4], record_digest_status: 'matched' }], gaps: [], counterevidence: []
  };
  return { id: 'step-' + id + '-' + revision, target, result: { evidence } };
}
const state = (steps, overrides = {}) => ({ steps, factor: 'temperature', min_studies: 2, metric: 'η10', ...overrides });

test('temperature reversal and explicit SI scale conversion align observed directions across source families', () => {
  const s = synthesizeInvestigation(state([
    step('A'), step('B', {
      temps: ['673.15 K', '573.15 K'], values: [.45, .40], units: ['V', 'V'],
      context: { ...protocol, loading: '200 µg/cm²', scan_rate: '0.005 V/s' }
    }),
  ]));
  assert.deepEqual(s.counts, { searched_studies: 2, numeric_studies: 2, controlled_studies: 2, aligned_studies: 2 });
  assert.ok(s.target_met);
  assert.deepEqual(s.contrasts.map(effect => effect.oriented_delta), [40, 50]);
  assert.deepEqual(s.contrasts.map(effect => effect.direction), ['increase', 'increase']);
  assert.equal(s.alignment_groups[0].directions.increase.length, 2);
  assert.equal(s.contrasts[1].citations[0].unit, 'V');
});

test('ratio-equivalent source formulas align across older frozen targets without conflating different compositions',()=>{
  assert.equal(synthesizeInvestigation(state([step('A'),step('B',{material:'Ni2Co4O8'})])).counts.aligned_studies,2);
  assert.equal(synthesizeInvestigation(state([step('A'),step('B',{material:'Ni2Co3O8'})])).counts.aligned_studies,0);
});

test('paper, normalized DOI, repeated step and identical source bytes form transitive families', () => {
  const first = step('A'), alternate = step('B', { doi: 'https://doi.org/10.5555%2FA' });
  const sameBytes = step('C', { digest: alternate.result.evidence.sources[0].sha256 });
  const s = synthesizeInvestigation(state([first, structuredClone(first), alternate, sameBytes]));
  assert.deepEqual(s.counts, { searched_studies: 1, numeric_studies: 1, controlled_studies: 1, aligned_studies: 0 });
  assert.equal(s.target_met, false);
  assert.equal(s.studies[0].paper_ids.length, 3);
  assert.equal(s.alignment_groups.length, 0);
});

test('otherwise controlled source effects identify incompatible protocol, preparation, range and state fields', () => {
  const one = step('A');
  for (const [other, reason] of [
    [step('B', { context: { ...protocol, electrolyte: '0.1 M KOH' } }), /电解液|electrolyte/],
    [step('B', { context: { ...protocol, normalization_basis: 'ECSA' } }), /归一化|normalization/],
    [step('B', { temps: ['500 °C', '700 °C'] }), /因素|因素区间|范围|取值/],
    [step('B', { stage: 'drying' }), /工序|操作/],
    [step('B', { specimen: 'post-test electrode' }), /样品状态/],
    [step('B', { material: 'CoFe2O4' }), /组成|材料/],
  ]) {
    const s = synthesizeInvestigation(state([one, other]));
    assert.equal(s.counts.controlled_studies, 2);
    assert.equal(s.counts.aligned_studies, 0);
    assert.match(s.contrasts.flatMap(c => c.cross_study_reasons).join(' '), reason);
  }
  const incomplete = step('B', { context: { reaction: 'OER', method: 'LSV', electrolyte: '1 M KOH', current_density: '10 mA/cm²' } });
  const limited = synthesizeInvestigation(state([one, incomplete]));
  assert.equal(limited.counts.controlled_studies, 2);
  assert.equal(limited.counts.aligned_studies, 0);
  assert.match(limited.contrasts[1].cross_study_reasons.join(' '), /归一化|normalization/);
  for (const [key, value] of [['electrolyte', 'KOH'], ['normalization_basis', 'area'], ['reference_scale', 'reference electrode']]) {
    const sparse = synthesizeInvestigation(state([step('A', { context: { ...protocol, [key]: value } }), step('B', { context: { ...protocol, [key]: value } })]));
    assert.equal(sparse.counts.aligned_studies, 0);
    assert.match(sparse.contrasts[0].cross_study_reasons.join(' '), new RegExp(key));
  }
});

test('conflicting quotations, unaligned designs and stale record references cannot support a factor conclusion', () => {
  const conflict = step('A'), confounded = step('B'), stale = step('C');
  conflict.result.evidence.observations[1].conflicts = [{ source_id: 'body', page: 5, quote: 'B 430 mV' }];
  confounded.result.evidence.contrasts[0].confounded = true;
  stale.result.evidence.observations[0].record_ref = { ...stale.target.ref, revision: 0 };
  const s = synthesizeInvestigation(state([conflict, confounded, stale]));
  assert.equal(s.counts.controlled_studies, 0);
  assert.equal(s.target_met, false);
  const issues = s.contrasts.flatMap(c => c.within_reasons).join(' ');
  assert.match(issues, /冲突/); assert.match(issues, /混杂/); assert.match(issues, /修订/);
  assert.ok(s.contrasts[0].citations.some(q => q.conflicts.some(c => c.page === 5)));
  const newer = step('A', { revision: 2 });
  newer.result.evidence.observations = []; newer.result.evidence.contrasts = [];
  const superseded = synthesizeInvestigation(state([step('A'), newer], { min_studies: 1 }));
  assert.equal(superseded.counts.controlled_studies, 0);
});

test('one aligned protocol can contain counter-directions and equal reported values without a significance decision', () => {
  const s = synthesizeInvestigation(state([step('A'), step('B', { values: [480, 440] }), step('C', { values: [430, 430] })]));
  assert.equal(s.counts.aligned_studies, 3);
  const d = s.alignment_groups[0].directions;
  assert.equal(d.increase.length, 1); assert.equal(d.decrease.length, 1); assert.equal(d.same_reported_value.length, 1);
});

test('factor matching respects unknown raw names and treats gas labels as a defined pair', () => {
  assert.ok(matchesStudyFactor('温度', { key: 'variable:calcination_temperature' }));
  assert.ok(!matchesStudyFactor('condition:temperature#2', { key: 'condition:temperature#1' }));
  const alias = { key: 'variable:treatment_temperature', control: { equivalent_key: 'condition:temperature#2' }, treatment: { equivalent_key: 'condition:temperature#2' } };
  assert.ok(matchesStudyFactor('condition:temperature#2', alias));
  assert.ok(!matchesStudyFactor('condition:temperature#2', { ...alias, treatment: { equivalent_key: 'condition:temperature#3' } }));
  assert.ok(matchesStudyFactor('气氛', { key: 'condition:atmosphere#1' }));
  assert.ok(!matchesStudyFactor('temperature', { key: 'condition:temperature_ramp_rate' }));
  assert.ok(matchesStudyFactor('Co fraction', { key: 'variable:Co_fraction' }));
  assert.ok(!matchesStudyFactor('Co fraction', { key: 'variable:CO_fraction' }));
  const s = synthesizeInvestigation(state([step('A', { factor: 'atmosphere', temps: ['air', 'Ar'] }), step('B', { factor: 'atmosphere', temps: ['argon', 'air'], values: [460, 420] })], { factor: '气氛' }));
  assert.equal(s.counts.aligned_studies, 2);
});

test('a cited common protocol allows alignment with original surplus measurements kept as checks', () => {
  const common = { reaction: 'OER', method: 'LSV', electrolyte: '1 M KOH', current_density: '10 mA cm^-2', protocol_id: 'doi:10.5555/protocol' };
  const matched = synthesizeInvestigation(state([step('A', { context: common }), step('B', { context: { ...common, protocol_id: 'https://doi.org/10.5555/protocol' } })]));
  assert.equal(matched.counts.aligned_studies, 2);
  const local = { ...common, protocol_id: 'Table 1' };
  assert.equal(synthesizeInvestigation(state([step('A', { context: local }), step('B', { context: local })])).counts.aligned_studies, 0);
});

test('within-paper temperature contrasts survive different gases while cross-paper synthesis distinguishes them', () => {
  const a = step('A'), b = step('B');
  b.result.evidence.contrasts[0].held_constant[1].value = 'nitrogen';
  const res = synthesizeInvestigation(state([a, b]));
  assert.equal(res.counts.controlled_studies, 2);
  assert.equal(res.counts.aligned_studies, 0);
  assert.match(res.contrasts[0].cross_study_reasons.join(' '), /恒定气氛/);
  b.result.evidence.contrasts[0].held_constant[1].value = 'air';
  b.result.evidence.contrasts[0].held_constant[0].value = '240 min';
  assert.equal(synthesizeInvestigation(state([a, b])).counts.aligned_studies, 2);
  b.result.evidence.contrasts[0].held_constant = [];
  assert.match(synthesizeInvestigation(state([a, b])).contrasts[1].cross_study_reasons.join(' '), /恒定气氛/);
});

test('HER and OER scope, current sign and unspecified material state cannot silently merge', () => {
  const context = { ...protocol, reaction: 'HER', current_density: '-10 mA/cm²' };
  const a = step('A', { context }), b = step('B', { context });
  assert.equal(synthesizeInvestigation(state([a, b], { metric: 'HER_overpotential -10 mA/cm²' })).counts.aligned_studies, 2);
  assert.equal(synthesizeInvestigation(state([a, b], { metric: 'OER_overpotential' })).counts.numeric_studies, 0);
  assert.equal(synthesizeInvestigation(state([a, b], { metric: 'HER_overpotential +10 mA/cm²' })).counts.numeric_studies, 0);
  b.target.synthesis_samples.A.specimen_state = 'unspecified'; b.target.synthesis_samples.B.specimen_state = 'unspecified';
  assert.equal(synthesizeInvestigation(state([a, b], { metric: 'HER_overpotential' })).counts.aligned_studies, 0);
});

test('the operation tied to a variable takes precedence over a general target label', () => {
  const a = step('A'), b = step('B');
  const setStage = (step, op) => {
    const f = step.result.evidence.contrasts[0].varied[0]; f.control.operation = op; f.treatment.operation = op;
  };
  setStage(a, 'Calcination was conducted for 4 h at 300 and 400 °C in the air');
  setStage(b, 'The precursor was calcined for four hours at the indicated temperatures.');
  assert.equal(synthesizeInvestigation(state([a, b])).counts.aligned_studies, 2);
  setStage(b, 'Carbonization was carried out for 4 h at elevated temperatures.');
  assert.equal(synthesizeInvestigation(state([a, b])).counts.aligned_studies, 0);
  setStage(b, 'The precursor was dried and calcined.');
  assert.match(synthesizeInvestigation(state([a, b])).contrasts[1].cross_study_reasons.join(' '), /工序/);
});

test('a documented V-to-mV conversion can recover a table contrast but cannot repair missing protocol or an uncertain temperature', () => {
  const mixed = step('A', { values: [.41, 420], units: ['V', 'mV'] });
  const pair = mixed.result.evidence.contrasts[0]; pair.comparable = false; pair.delta = null;
  pair.assessment = { status: 'measurement_not_comparable', explanation: '单位不同' };
  const s = synthesizeInvestigation(state([mixed], { min_studies: 1 }));
  assert.equal(s.contrasts[0].reported_delta, 10);
  assert.equal(s.target_met, true);
  delete mixed.result.evidence.observations[1].context.method;
  assert.equal(synthesizeInvestigation(state([mixed], { min_studies: 1 })).target_met, false);
  const broad = step('B', { temps: ['300–350 °C', '400 °C'] });
  const limit = synthesizeInvestigation(state([broad, step('C')]));
  assert.equal(limit.contrasts[0].oriented_delta, null);
  assert.equal(limit.counts.aligned_studies, 0);
});
