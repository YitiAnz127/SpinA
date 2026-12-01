import type { Investigation } from './investigation.ts';
import { synthesizeInvestigation } from './study-synthesis.ts';

const statusLabels = { ready: '可继续取证', running: '取证待完成', awaiting_evidence: '等待更多证据', budget_reached: '已达论文预算',
  review_ready: '可复核', awaiting_measurement: '等待实测' };
const verdictLabels = { consistent: '与事前预期相符', counterevidence: '与事前预期相反', undetermined: '证据不足以判定' };

type Synthesis = ReturnType<typeof synthesizeInvestigation>;

function coverage(summary: Synthesis): string {
  const c = summary.counts;
  return `已核查 ${c.searched_studies} 个文献来源，${c.numeric_studies} 个有原文数值，${c.controlled_studies} 个有符合要求的论文内单因素对照；同一协议可跨文对齐的最多 ${c.aligned_studies} 个。`;
}

export function studySynthesisReport(summary: Synthesis): string {
  const lines = [`研究变量　${summary.factor ?? '按各对照的实际变量分组'}　目标来源数 ${summary.min_studies}`, coverage(summary)];
  for (const group of summary.alignment_groups) {
    lines.push('', `已对齐　${group.study_ids.join('、')}`);
    for (const [name, ids] of Object.entries(group.directions)) {
      if (ids.length) lines.push(`  ${({increase:'上升',decrease:'下降',same_reported_value:'报告值相同',mixed:'来源内部方向不一'})[name]}　${ids.join('、')}`);
    }
  }
  for (const study of summary.studies) {
    const effects = summary.contrasts.filter(c => c.study_id === study.id);
    lines.push('', `${study.paper_ids.join('、')}　${study.dois.join('、')}`);
    for (const effect of effects.filter(item => item.controlled).slice(0, 12)) {
      const cites = effect.citations.map(c => `${c.sample_id} ${c.raw_value} ${c.unit}（${c.source_id} p.${c.page}）`).join('，');
      lines.push(`  ${effect.control} → ${effect.treatment}　${effect.endpoint}　报告值差 ${effect.reported_delta} ${effect.unit}　${cites}`);
    }
    const reasons = new Set([...effects.flatMap(c => [...c.within_reasons,...c.cross_study_reasons]), ...study.reasons]);
    for (const reason of [...reasons].slice(0, 12)) lines.push('  ' + reason);
  }
  lines.push('', ...summary.limitations);
  return lines.join('\n');
}

export function investigationReport(state: Investigation): string {
  const lines = [`${state.id}　${statusLabels[state.status]}`, state.question,
    `指标 ${state.metric}　已登记 ${state.steps.length}/${state.budget} 篇　候选 ${state.candidates.length} 篇`, ...state.warnings];
  if (state.factor || (state.min_studies ?? 1) > 1) {
    const summary = synthesizeInvestigation(state);
    lines.push(`研究变量 ${state.factor ?? '按实际对照'}　所需来源 ${summary.min_studies}`, coverage(summary));
  }
  for (const step of state.steps) {
    lines.push('', `${step.target.ref.paper_id}　${step.target.doi}　${step.target.ref.version} r${step.target.ref.revision}　步骤 ${step.id}`, step.expected);
    if (step.target.indexed_pages) lines.push(`本地索引候选页　${step.target.indexed_pages.pages.join('、')}（用以安排取证顺序）`);
    if (step.read_failures) lines.push(`取证曾失败 ${step.read_failures.count} 次，最近原因：${step.read_failures.last_error}`);
    if (!step.result) { lines.push(step.source_error?.reason ?? '取证尚未完成，可以恢复。'); continue; }
    const { evidence, finding } = step.result;
    lines.push(`${verdictLabels[finding.verdict]}。 ${finding.explanation}`);
    for (const row of evidence.observations.slice(0, 16)) {
      const source = evidence.sources.find(item => item.id === row.source_id);
      lines.push(`  ${row.sample_id}　${row.endpoint}（${row.metric_label}）　${row.raw_value} ${row.unit}（${row.source_id} ${source?.kind ?? ''} p.${row.page}，${row.table}）`);
      for (const conflict of row.conflicts) lines.push(`    冲突原文 ${conflict.source_id} p.${conflict.page}：「${conflict.quote}」`);
    }
    for (const pair of evidence.contrasts.slice(0, 16)) {
      const varied = pair.varied.map(field => field.label).join('、');
      lines.push(`  ${pair.control} → ${pair.treatment}　${pair.metric_label}　${pair.delta === null ? '缺少可比差值' : `${pair.delta} ${pair.unit}`}　${pair.assessment.explanation}${varied ? `（${varied}）` : ''}`);
    }
    if (evidence.observations.length > 16 || evidence.contrasts.length > 16) lines.push('更多样品、对照和引文可在 status --json 查看。');
    const unpinned = evidence.sources.filter(source => source.record_digest_status === 'legacy_unpinned');
    if (unpinned.length) lines.push('历史记录未存原件摘要；本轮另存了实际读取文件的 SHA-256。');
    for (const note of [...evidence.counterevidence, ...evidence.gaps, ...evidence.next_actions]) lines.push('  ' + note);
  }
  const revision = state.hypothesis_revisions?.at(-1);
  if (revision) {
    lines.push('', `竞争假设修订 ${state.hypothesis_revisions!.length}　${revision.paper_id}　${revision.step_id}（系统假设）`);
    for (const hypothesis of revision.hypotheses) lines.push(`  ${hypothesis.statement}　预测：${hypothesis.predicts.map(p => p.observable + ' ' + p.expected).join('、')}`);
    for (const pair of revision.discrimination.pairs) lines.push(`  ${pair.explanation}`);
    for (const gap of revision.discrimination.unresolved) lines.push('  ' + gap);
  }
  if (state.discovery?.result) {
    lines.push('', `Crossref 题录候选（待核原件），检索词：${state.discovery.query}`);
    for (const item of state.discovery.result.candidates) lines.push(`  ${item.title}　${item.year ?? ''}　${item.url}`);
    if (!state.discovery.result.candidates.length) lines.push('本次没有新增题录候选。');
  } else if (state.discovery?.last_error) lines.push('题录检索待重试：' + state.discovery.last_error);
  for (const item of state.measurements) {
    lines.push('', `${item.id}　${item.plan.metric}　${item.plan.conditions}　${item.plan.protocol}`);
    if (item.result) lines.push(`研究者回填　${verdictLabels[item.result.finding.verdict]}。 ${item.result.finding.explanation}`);
    else lines.push('预测已登记，等待原始文件和实际读数。');
    const assessment = item.result?.hypothesis_assessment;
    if (assessment) {
      lines.push(`冻结版本 ${assessment.revision_id ?? '历史记录'} 的预测判读（机制仍待验证）`);
      for (const h of assessment.hypotheses) lines.push(`  ${h.statement}　${verdictLabels[h.prediction_verdict]}。 ${h.reason}`);
    }
  }
  if (state.stop_reason) lines.push('', state.stop_reason);
  return lines.join('\n');
}
