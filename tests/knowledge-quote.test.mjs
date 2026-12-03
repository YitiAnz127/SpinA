import test from 'node:test';
import assert from 'node:assert/strict';
import { checkKnowledgeQuote } from '../src/knowledge-quote.ts';

const text = 'The sample was held for 2 h\nat 350 °C. The scan rate was 20 mV/s. It was heated to about 600 K. A separate phase was CoO.';
const row = {paper_id:'P',source_id:'S',page:2,source_kind:'body',path:'paper.pdf',sha256:'f'.repeat(64),text};
const pages = {bySource:new Map([[JSON.stringify(['P','S']),new Map([[2,row]])]])};
const lookup = (quote, quantities = [], extra = {}) => checkKnowledgeQuote(pages, {paper_id:'P',source_id:'S',page:2,quote,quantities,...extra});

test('locates the actual physical-page substring and checks equivalent simple units only in that quote', () => {
  const r = lookup('held for 2 h at 350 °C.', ['120 min','350 oC','351 °C','7 rpm']);
  assert.equal(r.status,'quote_located');
  assert.equal(r.excerpt,'held for 2 h\nat 350 °C.');
  assert.equal(row.text.slice(r.start,r.end),r.excerpt);
  assert.deepEqual(r.quantities.map(x=>x.status),['number_and_unit_present','number_and_unit_present','not_in_quote','unsupported_expression']);
  const converted=lookup('held for 2 h at 350 °C.', ['120 s','623.15 K']);
  assert.equal(converted.quantities[0].status,'not_in_quote');
  assert.deepEqual(converted.quantities[0].equivalents,[{source_value:'2 h',value:7200,unit:'s'}]);
  assert.equal(converted.quantities[1].status,'number_and_unit_present');
  assert.equal(converted.quantities[1].equivalents[0].value,623.15);
  assert.equal(lookup('held for 2 h at 350 °C.',[],{source_id:'si'}).status,'source_page_unavailable');
  assert.equal(lookup('held for 2 h at 351 °C.').status,'quote_not_found');
  assert.equal(lookup('phase was COo.').status,'quote_not_found');
});

test('keeps rate and approximate qualifiers even when the quoted span ends early', () => {
  assert.equal(lookup('scan rate was 20 mV',['20 mV']).quantities[0].status,'qualified_or_rate');
  assert.equal(lookup('600 K. A separate phase',['600 K']).quantities[0].status,'qualified_or_rate');
  assert.equal(lookup('50 °C. The scan rate').status,'quote_not_found');
  assert.equal(lookup('held for 2 h at 35').status,'quote_not_found');
});

test('binds adjacent case-sensitive sample labels before ranking, rejects a swap and Tafel slopes', () => {
  const raw='369 mV (CuFe₂O₄) < 386 mV (NiFe₂O₄) < 448 mV (CoFe₂O₄). Tafel slope: 88 mV dec-1.';
  const s={bySource:new Map([[JSON.stringify(['P','S']),new Map([[2,{...row,text:raw}]])]])};
  const run=(assignments,quantities=[])=>checkKnowledgeQuote(s,{paper_id:'P',source_id:'S',page:2,quote:raw,assignments,quantities});
  const correct=run([{label:'NiFe2O4',quantity:'0.386 V'},{label:'CuFe2O4',quantity:'369 mV'}],['88 mV']);
  assert.deepEqual(correct.ascending,[{label:'CuFe2O4',value:369},{label:'NiFe2O4',value:386}]);
  assert.equal(correct.quantities[0].status,'qualified_or_rate');
  const swap=run([{label:'NiFe2O4',quantity:'369 mV'},{label:'CuFe2O4',quantity:'386 mV'}]);
  assert.equal(swap.ascending,undefined);
  assert.ok(swap.assignments.every(a=>a.status==='label_not_bound'));
});
