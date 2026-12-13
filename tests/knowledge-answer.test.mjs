import assert from 'node:assert/strict';
import test from 'node:test';
import { auditKnowledgeAnswer } from '../src/knowledge-answer.ts';

const hits=[
  {evidence_id:'E2',paper_id:'SPINA-0206',source_id:'src_1',page:5,sample:'N-CuCo2O4@N-C-2',quote:'The oxide was annealed for 2 h.'},
  {evidence_id:'E3',paper_id:'SPINA-0090',source_id:'src_1',page:7,quote:'The band gap was 2.1 eV.'},
];
test('surfaces a copied duration attached to a different sample and a value missing from the cited text',()=>{
  const audit=auditKnowledgeAnswer('核对15Ni/NiAl2O4与N-CuCo2O4@N-C-2。',
    '15Ni/NiAl2O4为2 h [SPINA-0206|src_1|p5]；E1 的过电位为0.35 V [SPINA-0090|src_1|p7]。',hits);
  assert.equal(audit.flagged_groups,2);
  assert.deepEqual(audit.clauses.flatMap(c=>c.issues.map(i=>i.kind)),['sample_not_visible_at_tag','excerpt_id_mismatch','quantity_not_visible_at_tag']);
});
test('accepts a supported unit conversion and makes missing page tags explicit',()=>{
  assert.equal(auditKnowledgeAnswer('核对N-CuCo2O4@N-C-2','E2 保温120 min [SPINA-0206|src_1|p5]',hits).flagged_groups,0);
  assert.equal(auditKnowledgeAnswer('核对时长','尚无证据。',hits).status,'no_page_tags');
  assert.equal(auditKnowledgeAnswer('核对时长','2 h [SPINA-0206|src_2|p5]',hits).clauses[0].issues[0].kind,'page_not_shown');
});
test('audits grouped citations without claiming per-sample attribution',()=>{
  const r=auditKnowledgeAnswer('核对温度','400 °C [SPINA-0206|src_1|p5; SPINA-0090|src_1|p7]',hits);
  assert.equal(r.checked_tags,2);
  assert.ok(r.clauses[0].shared_citation_scope);
  assert.equal(r.clauses[0].issues[0].kind,'quantity_not_visible_at_tag');
});

test('work library NEW identifiers are valid page tags, not material names',()=>{
  const packet = [{...hits[0],paper_id:'NEW-0157'}];
  const result = auditKnowledgeAnswer('核对 NEW-0157','NEW-0157 的保温时间为 2 h [NEW-0157|src_1|p5]',packet);
  assert.equal(result.checked_tags,1);
  assert.equal(result.flagged_groups,0);
  assert.equal(auditKnowledgeAnswer('核对时长','1 h [NEW-0157|src_1|p6]',packet).clauses[0].issues[0].kind,'page_not_shown');
});

test('a rate or approximate quantity does not support an exact endpoint of the same magnitude',()=>{
  const evidence=[{...hits[0],quote:'Scanned at 20 mV/s after heating to about 350 °C.'}];
  const r=auditKnowledgeAnswer('核对电位和温度','20 mV 与 350 °C [SPINA-0206|src_1|p5]',evidence);
  assert.deepEqual(r.clauses[0].issues.map(i=>i.kind),['source_quantity_qualified_or_rate','source_quantity_qualified_or_rate']);
});
