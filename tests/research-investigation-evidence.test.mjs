import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ExperimentStore } from '../src/distillation/store.ts';
import { analyzeInvestigationDocuments, collectInvestigationEvidence } from '../src/research/investigation-evidence.ts';
import { makeRecord, makeSample } from './helpers/research-fixtures.mjs';

const sha = '1'.repeat(64);
const samples = ['a30', 'a50', 'b60', 'b80'].map((code, i) => makeSample({
  id: 'oxide_' + code, name: 'Oxide_' + code, temperature: (300 + i * 100) + ' °C',
  extraCondition: { name: 'atmosphere', value: i < 2 ? 'air' : 'inert' },
}));
const paper = makeRecord({ samples, revision: 4 });
const caption = 'Table 3. OER overpotential measured by LSV in 1 M KOH.';
const header = ['Material', 'Sample', 'η1 [mV]', 'η10 at 10 mA cm−2 [mV]', 'Δη10 [%]'];
const rows = [
  ['Oxide', 'a30', '311', '405 ± 3', '4'], ['', 'a50', '323', '405', '6'],
  ['', 'b60', '321', '420', '7'], ['', 'b80', '339', '447', '9'],
];
const source = (pages, digest = sha) => ({ id: 'renumbered', kind: 'body', path: paper.sources[0].path, sha256: digest, pages });
const page = (changes = {}) => ({ number: 5, text: caption, extraction_method: 'pdfplumber',
  tables: [{ bbox: [1, 1, 2, 2], rows: [header, ...rows] }], ...changes });
const run = (pages, metric = 'eta10', selected) =>
  analyzeInvestigationDocuments(paper, 'verified', [source(pages)], { metric, samples: selected });

test('binds merged material, uncertainty and η10, keeps all six unique pairs and the revision', () => {
  const result = run([page()]);
  assert.equal(result.observations.length, 4);
  assert.deepEqual(result.observations.map(r => r.value), [405, 405, 420, 447]);
  assert.equal(result.observations[0].raw_value, '405 ± 3');
  assert.equal(result.observations[0].uncertainty.value, 3);
  assert.equal(result.observations[0].uncertainty.unit, 'mV');
  assert.equal(result.observations[0].uncertainty.kind, null);
  assert.ok(result.observations.every(r => r.record_ref.revision === 4 && r.unit === 'mV' && r.endpoint === 'η10'));
  assert.deepEqual(result.observations[1].context, { reaction: 'OER', method: 'LSV', electrolyte: '1 M KOH', current_density: '10 mA cm^-2' });
  assert.ok(result.observations[1].evidence.some(e => e.source_id === 'src_1' && e.page === 5 && e.location.includes('合并样品栏') && e.quote.includes('Oxide')));
  assert.equal(result.sources[0].record_digest_status, 'legacy_unpinned');
  assert.deepEqual(result.sources[0].evidence_pages, [5]);
  assert.equal(result.contrasts.length, 6);
  const within = result.contrasts.find(r => r.control === 'oxide_b60' && r.treatment === 'oxide_b80');
  assert.equal(within.comparable, true); assert.equal(within.delta, 27); assert.equal(within.confounded, false);
  const across = result.contrasts.find(r => r.control === 'oxide_a30' && r.treatment === 'oxide_b60');
  assert.equal(across.confounded, true); assert.equal(across.raw_delta, 15);
  assert.match(across.assessment.explanation, /不能把观察差异单独归因/);
});

test('the campaign preserves a table-scoped SD, row replicate count and relative error unit', () => {
  const measured = { bbox: [], rows: [['Sample','OER η10 at 10 mA cm−2 [mV]','n'], ['oxide_a30','405 ± 3%','4']] };
  const result = run([page({text: caption + ' All values are mean ± standard deviation.', tables:[measured]})]);
  assert.deepEqual(result.observations[0].uncertainty,{value:3,kind:'sd',unit:'%',replicates:4,raw:'405 ± 3%'});
  assert.ok(result.observations[0].evidence.some(item=>item.quote.includes('standard deviation')));
});

test('a qualified symbol never matches η1, η100, Δη10 or HER literature rows', () => {
  const related = ['Sample', 'η1 [mV]', 'η100 [mV]', 'Δη10 [mV]', 'η10 [%]'];
  const table = { rows: [related, ['oxide_a30', '2', '3', '4', '5']], bbox: [] };
  const data = run([page({ tables: [table] }), page({ number: 6, text: 'Table 3. HER overpotential from LSV in 1 M KOH.' }),
    page({ number: 7, text: 'Table 4. OER and HER overpotentials.' }),
    page({ number: 8, tables: [{ bbox: [], rows: [['Sample', 'OER η10 [mV]', 'Reference'], ['oxide_a30', '459', 'Smith 2020']] }] })]);
  assert.deepEqual(data.observations, []);
  assert.ok(data.gaps.length);
});

test('a row using a range or ambiguous samples cannot be promoted to an exact observation', () => {
  const data = run([page({ tables: [{ bbox: [], rows: [
    ['Sample', 'OER η10 at 10 mA cm−2 [mV]'],
    ['oxide_a30 / oxide_b60', '401'], ['oxide_a50', '320–340'], ['oxide_b60', '<420'],
  ] }] })]);
  assert.deepEqual(data.observations, []);
  assert.ok(data.gaps.some(g => g.includes('无法唯一')));
  assert.ok(data.gaps.some(g => g.includes('320–340')));
});

test('page-bounded native evidence preserves disagreement and raw delta without using it as a strict comparison', () => {
  const rootText = 'For OER measurements the electrolyte was 1 M KOH. We used LSV for the overpotential reported in Table 3. In the OER series, Oxide_a50 (with η10 = 402 mV). For HER, Oxide_a30 (with η10 = 250 mV).';
  const lines = ['Table 3. OER overpotentials measured by LSV in 1 M KOH.',
    'Sample   η1 [mV]   η10 at 10 mA cm−2 [mV]   Δη10 [%]',
    'Oxide a30    315   400   3.3', 'a50   318   405   2.4'];
  const data = run([{ number: 4, text: rootText }, page({ tables: [], native_text: lines.join('\n') })], 'η10', ['oxide_a30', 'oxide_a50']);
  assert.deepEqual(data.observations.map(o => [o.sample_id, o.value]), [['oxide_a30', 400], ['oxide_a50', 405]]);
  assert.equal(data.observations[0].conflicts.length, 0);
  assert.equal(data.observations[1].conflicts[0].page, 4);
  assert.match(data.observations[1].conflicts[0].quote, /402 mV/);
  assert.match(data.counterevidence.join(' '), /405 mV.*402 mV/);
  assert.equal(data.contrasts[0].comparable, false);
  assert.equal(data.contrasts[0].delta, null); assert.equal(data.contrasts[0].raw_delta, 5);
});

test('omitted measurement context and unequal row protocols keep a numeric difference descriptive only', () => {
  const noProtocol = run([page({ text: 'Table 3. OER overpotentials.' })], 'eta10', ['oxide_a30', 'oxide_a50']);
  assert.equal(noProtocol.contrasts[0].raw_delta, 0); assert.equal(noProtocol.contrasts[0].delta, null);
  const grid = [header.concat('Electrolyte'), ...rows.map((row, i) => row.concat(i ? '1 M KOH' : '0.1 M KOH'))];
  const differing = run([page({ tables: [{ rows: grid, bbox: [] }] })], 'eta10', ['oxide_a30', 'oxide_a50']);
  assert.equal(differing.contrasts[0].comparable, false);
  assert.match(differing.contrasts[0].assessment.explanation, /条件不一致/);
});

test('volts and millivolts resolve the same endpoint and keep distinct contradictory passages on one page', () => {
  const voltTable = page({ tables: [{ bbox: [], rows: [
    ['Sample', 'η10 at 10 mA cm−2 [V]'], ['oxide_a30', '0.1001'], ['oxide_a50', '0.405'],
  ] }] });
  const prose = { number: 6, text: 'For OER, Oxide_a30 (with η10 = 100.1 mV). ' +
    'For OER, Oxide_a50 (with η10 = 4.02e2 mV). For OER, Oxide_a50 (with η10 = 404 mV).' };
  const data = run([voltTable, prose], 'η10', ['oxide_a30', 'oxide_a50']);
  assert.equal(data.observations[0].conflicts.length, 0);
  assert.deepEqual(data.observations[1].conflicts.map(c => c.quote.match(/([\d.e]+ mV)$/u)?.[1]), ['4.02e2 mV', '404 mV']);
  assert.equal(data.contrasts[0].comparable, false);
  assert.match(data.counterevidence.join(' '), /0\.405 V.*4\.02e2 mV/);
  const mv = run([page(), { ...prose, text: 'For OER, Oxide_a50 (with η10 = 0.402 V).' }]);
  assert.equal(mv.observations[1].conflicts.length, 1);
});

test('an unchecked OCR passage cannot invalidate a verified table contrast', () => {
  const ocr = { number: 6, extraction_method: 'tesseract', text: 'For OER, Oxide_a50 (with η10 = 499 mV).' };
  const data = run([page(), ocr], 'η10', ['oxide_a30', 'oxide_a50']);
  assert.equal(data.observations[1].conflicts.length, 0);
  assert.equal(data.contrasts[0].comparable, true);
  assert.ok(data.gaps.some(note => note.includes('OCR')));
  const protocol = { ...ocr, text: 'Table 3 shows the OER overpotential measured by LSV in 1 M KOH.' };
  const missing = run([page({ text: 'Table 3. OER overpotentials.' }), protocol], 'η10', ['oxide_a30', 'oxide_a50']);
  assert.equal(missing.observations[0].context.method, undefined);
  assert.equal(missing.contrasts[0].comparable, false);
});

test('side-by-side half-reactions bind only their own conditions, scales and prose conflicts', () => {
  const two = ['Sample', 'HER η10 at −10 mA cm−2 [mV]', 'OER η10 at +10 mA cm−2 [mV]', 'Δη10 [%]',
    'OER reference electrode', 'OER reference scale', 'HER reference scale', 'OER catalyst loading (mg cm−2)',
    'OER iR correction (%)', 'HER scan rate (mV/s)', 'Electrolyte'];
  const pages = [
    page({ text: 'Table 2. OER and HER measurements. For OER, current was normalized to geometric area; for HER, current was normalized to ECSA.',
      tables: [{rows: [two,['oxide_a30','113','325','5','Ag/AgCl','RHE','SHE','0.20','85','3','ambiguous']],bbox:[]}] }),
    {number:6,text:'For HER, Oxide_a30 (with η10 = 115 mV). For OER, Oxide_a30 (with η10 = 325 mV).'},
  ];
  const [oer] = run(pages,'OER η10',['oxide_a30']).observations;
  const [her] = run(pages,'HER η10',['oxide_a30']).observations;
  assert.equal(oer.value,325); assert.equal(her.value,113);
  assert.equal(oer.context.current_density,'+10 mA cm^-2'); assert.equal(her.context.current_density,'-10 mA cm^-2');
  assert.equal(oer.context.ir_correction,'85%'); assert.equal(oer.context.loading,'0.20 mg cm-2');
  assert.equal(oer.context.reference_electrode,'Ag/AgCl'); assert.equal(oer.context.reference_scale,'RHE');
  assert.equal(oer.context.normalization_basis,'geometric area'); assert.equal(oer.context.scan_rate,undefined);
  assert.equal(her.context.reference_scale,'SHE'); assert.equal(her.context.ir_correction,undefined);
  assert.equal(her.context.normalization_basis,'ECSA'); assert.equal(her.context.scan_rate,'3 mV/s');
  assert.equal(oer.context.electrolyte,undefined); assert.equal(her.context.electrolyte,undefined);
  assert.equal(oer.conflicts.length,0); assert.equal(her.conflicts[0].page,6);
  assert.ok(oer.evidence.some(e=>e.page===5 && e.location.includes('loading') && e.quote.includes('0.20')));
  const grouped = page({text:'Table 2. HER and OER activities.',tables:[{bbox:[],rows:[
    ['Sample','HER','','OER',''],['','η1 [mV]','η10 [mV]','η1 [mV]','η10 [mV]'],['oxide_a30','37','113','210','325'],
  ]}]});
  assert.equal(run([grouped],'HER η10',['oxide_a30']).observations[0].value,113);
  assert.equal(run([grouped],'OER η10',['oxide_a30']).observations[0].value,325);
});

test('an explicit reference electrode is separate from conversion to a reported scale and from an unassigned standard potential', () => {
  const grid = {rows:[['Sample','OER η10 at 10 mA cm−2 [mV]'],['oxide_a30','325']],bbox:[]};
  const get = text => run([page({text:'Table 2. OER overpotential. '+text,tables:[grid]})], 'OER η10', ['oxide_a30']).observations[0];
  const row = get('An Ag/AgCl reference electrode was used. Potentials were converted to RHE. Catalyst loading was 0.20 mg/cm². Scan rate: 5 mV/s. Protocol ID: ISO-17025. 85% iR compensation was used.');
  assert.equal(row.context.reference_electrode,'Ag/AgCl'); assert.equal(row.context.reference_scale,'RHE');
  assert.equal(row.context.loading,'0.20 mg/cm2'); assert.equal(row.context.scan_rate,'5 mV/s');
  assert.equal(row.context.protocol_id,'ISO-17025'); assert.equal(row.context.ir_correction,'85%');
  const only = get('An Ag/AgCl reference electrode was used. The thermodynamic standard potential is 1.229 V vs. RHE.');
  assert.equal(only.context.reference_electrode,'Ag/AgCl'); assert.equal(only.context.reference_scale,undefined);
});

test('an explicit table footnote and printed column units survive extraction', () => {
  const grid = { rows: [
    ['Sample','OER η10 [mV vs. RHE]','Catalyst loading (mg)','Scan rate (V/min)'],
    ['oxide_a30','300','0.20','0.30'],
    ['Note: All measurements used 90% iR compensation.','','',''],
    ['Only other samples used 100% iR compensation.','','',''],
  ], bbox:[] };
  const [row] = run([page({text:'Table 1. OER parameters.',tables:[grid]})], 'OER η10', ['oxide_a30']).observations;
  assert.equal(row.context.reference_scale,'RHE'); assert.equal(row.context.reference_electrode,undefined);
  assert.equal(row.context.ir_correction,'90%'); assert.equal(row.context.loading,'0.20 mg'); assert.equal(row.context.scan_rate,'0.30 V/min');
  assert.ok(row.evidence.some(e=>e.page===5 && e.quote.includes('90% iR compensation')));
});

test('numeric fields from different preparation operations do not establish a one-variable design', () => {
  const changed = structuredClone(paper);
  const step = changed.draft.samples[1].steps[0];
  step.operation.raw = 'drying'; step.operation.value = 'drying';
  const result = analyzeInvestigationDocuments(changed, 'verified', [source([page()])], { metric: 'eta10', samples: ['oxide_a30', 'oxide_a50'] });
  assert.equal(result.contrasts[0].delta, 0);
  assert.equal(result.contrasts[0].assessment.status, 'unresolved_design');
  assert.ok(result.contrasts[0].not_aligned.some(f => f.key.startsWith('condition:temperature')));
});

test('other structured table metrics use their own reported units and testing conditions', () => {
  const h2 = page({ text: 'Table 4. Photocatalytic hydrogen production using a 300 W Xe lamp and TEOA as sacrificial agent.',
    tables: [{ rows: [['Sample', 'H2 evolution rate (µmol g−1 h−1)'], ['oxide_a30', '19'], ['oxide_a50', '23']], bbox: [] }] });
  const result = run([h2], 'h2_evolution_rate', ['oxide_a30', 'oxide_a50']);
  assert.deepEqual(result.observations.map(o => o.value), [19, 23]);
  assert.equal(result.observations[0].context.light_source, '300 W Xe lamp');
  assert.equal(result.contrasts[0].delta, 4);
});

test('input scope, duplicate rows, source changes and missing files limit claims', async () => {
  assert.throws(() => run([page()], 'eta10', ['missing']), /没有样品/);
  assert.throws(() => run([page()], 'eta10', ['oxide_a30', 'oxide_a30']), /重复/);
  const pinned = { ...paper, sources: paper.sources.map(s => ({ ...s, sha256: sha })) };
  assert.throws(() => analyzeInvestigationDocuments(pinned, 'verified', [source([page()], '2'.repeat(64))], { metric: 'eta10' }), /来源已改变/);
  const duplicate = run([page({ tables: [{ rows: [header, ...rows, rows[0]], bbox: [] }] })], 'η10', ['oxide_a30', 'oxide_b60']);
  assert.equal(duplicate.contrasts[0].delta, null);
  assert.match(duplicate.contrasts[0].assessment.explanation, /多个表格数值/);
  const knowledge = { getPaper: () => paper, getReferencedPaper: () => paper };
  const unavailable = await collectInvestigationEvidence(process.cwd(), knowledge, { paper_id: paper.paper.paper_id, metric: 'eta10' });
  assert.equal(unavailable.sources[0].record_digest_status, 'unavailable');
  assert.ok(unavailable.gaps.some(g => g.includes('原件读取失败')));
  await assert.rejects(collectInvestigationEvidence(process.cwd(), knowledge, { paper_id: 'M', metric: 'eta10',
    record_ref: { paper_id: 'OTHER', version: 'verified', revision: 1, verified_at: '' } }), /不一致/);
  await assert.rejects(collectInvestigationEvidence(process.cwd(), knowledge, { paper_id: 'M', metric: 'eta10' }, AbortSignal.abort()), { name: 'AbortError' });
});

const root = process.cwd();
test('onsite OER table agrees on η10 and separately records the printed η1 discrepancy',
  { skip: !existsSync(resolve(root, 'data/paper/10.3390_ma13183918.pdf')) || !existsSync(resolve(root, 'data/demo/spina.sqlite')) },
  async () => {
    const db = await ExperimentStore.openReadOnly(resolve(root, 'data/demo/spina.sqlite'));
    try {
      const all = await collectInvestigationEvidence(root, db, { paper_id: 'SPINA-0202', metric: 'oer_overpotential' });
      const target = all.observations.filter(o => o.endpoint === 'η10');
      assert.deepEqual(target.map(o => o.value), [420, 420, 430, 454]);
      assert.ok(target.every(o => o.page === 8 && o.context.current_density === '10 mA cm^-2' && o.context.method === 'LSV'));
      assert.deepEqual(all.sources[0].evidence_pages, [7, 8]);
      assert.match(all.sources[0].sha256, /^[a-f0-9]{64}$/);
      assert.ok(all.counterevidence.some(c => c.includes('328 mV') && c.includes('326 mV')));
      const pair = all.contrasts.find(c => c.metric_label === 'η10' && c.control.endsWith('i600') && c.treatment.endsWith('i800'));
      assert.equal(pair.delta, 24); assert.equal(pair.confounded, false);
      assert.deepEqual(pair.varied.map(v => [v.control.value, v.treatment.value]), [['600 °C', '800 °C']]);
      const equal = all.contrasts.find(c => c.metric_label === 'η10' && c.control.endsWith('a300') && c.treatment.endsWith('a400'));
      assert.equal(equal.delta, 0);
      const her = await collectInvestigationEvidence(root, db, {paper_id:'SPINA-0202',metric:'HER η10'});
      assert.equal(her.observations.length, 0);
    } finally { db.close(); }
  });
