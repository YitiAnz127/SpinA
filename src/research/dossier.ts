import type { Investigation } from './investigation.ts';
import { normalizeDoi } from './literature-discovery.ts';
import { synthesizeInvestigation } from './study-synthesis.ts';

const literal = (value: unknown) => String(value ?? '未记录').replace(/\s+/gu,' ').trim()
  .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/[\\|`*_\[\]#!~]/g,'\\$&');
const tableRow = (cells: unknown[]) => '| ' + cells.map(literal).join(' | ') + ' |';
function publication(doi: string) {
  const id = normalizeDoi(doi);
  return id ? `[${literal(id)}](<https://doi.org/${id.split('/').map(encodeURIComponent).join('/')}>)` : literal(doi || '未登记 DOI');
}
const verdict = {consistent:'与预测相符', counterevidence:'与预测相反', undetermined:'暂无法判断'};

/** Render the stored revision, including all observations, unsuccessful reads and revisions. */
export function investigationMarkdown(state: Investigation): string {
  const summary = synthesizeInvestigation(state);
  const counts = summary.counts;
  const lines = [`# ${literal(state.question)}`, '',
    `课题 ${literal(state.id)} · 修订 ${state.revision} · ${literal(state.updated_at)}`, '',
    `指标为 ${literal(state.metric)}，研究变量为 ${literal(state.factor ?? '按各对照的实际变量分组')}。已使用 ${state.steps.length}/${state.budget} 个论文取证名额。`, '',
    `核查 ${counts.searched_studies} 个文献来源，${counts.numeric_studies} 个有原文数值，${counts.controlled_studies} 个有符合要求的论文内对照。能在同一协议下跨文对齐的最多有 ${counts.aligned_studies} 个。所设来源目标为 ${summary.min_studies}，${summary.target_met ? '已达到' : '尚未达到'}。`, '',
    `课题状态为 ${literal(state.status)}。${literal(state.stop_reason || '等待下一步取证。')}`];
  const notes = (title: string, values: string[]) => {
    if (values.length) lines.push('', `**${title}**`, '', ...[...new Set(values)].map(v => '- ' + literal(v)));
  };
  notes('范围与限制', [...state.warnings, ...summary.limitations]);
  for (const group of summary.alignment_groups) {
    lines.push('', '## 同协议来源对照', '', literal(group.study_ids.join('、')), '',
      tableRow(['核对项','共同取值']), '| --- | --- |', ...Object.entries(group.signature).map(entry => tableRow(entry)));
    notes('按统一因素方向观察到的结果', [
      ['升高',group.directions.increase], ['降低',group.directions.decrease],
      ['报告值相同',group.directions.same_reported_value], ['同一来源内部方向不一',group.directions.mixed],
    ].flatMap(([label, ids]) => Array.isArray(ids) && ids.length ? [label + '：' + ids.join('、')] : []));
  }
  for (const [index, step] of state.steps.entries()) {
    const target = step.target;
    lines.push('', `## ${index + 1}. ${literal(target.ref.paper_id)}`, '', publication(target.doi),
      '', `记录版本 ${literal(target.ref.version)} r${target.ref.revision}（${literal(target.ref.verified_at)}）。登记时间 ${literal(step.planned_at)}。`,
      '', `事前预期　${literal(step.expected)}`);
    if (step.read_failures) lines.push('',`取证失败记录　${step.read_failures.count} 次。最近原因　${literal(step.read_failures.last_error)}。`);
    if (!step.result) { lines.push('', literal(step.source_error?.reason ?? '取证尚未完成')); continue; }
    const { evidence, finding } = step.result;
    lines.push('', `判读　${verdict[finding.verdict]}。${literal(finding.explanation)}`);
    if (evidence.observations.length) {
      lines.push('',tableRow(['样品','端点','原表读数','单位','测量条件','来源','原文证据']), '| --- | --- | --- | --- | --- | --- | --- |');
      for (const row of evidence.observations) {
        const cite = row.evidence.find(e => e.source_id === row.source_id && e.page === row.page && e.quote);
        const context = Object.entries(row.context).map(([field,value]) => field + '=' + value).join('，');
        lines.push(tableRow([row.sample_id,row.endpoint,row.raw_value,row.unit,context || '待核',`${row.source_id} p.${row.page} ${row.table}`,cite?.quote]));
      }
      notes('与表格不一致的原文', evidence.observations.flatMap(row => row.conflicts.map(c => `${row.sample_id} · ${row.endpoint} · ${c.source_id} p.${c.page}　${c.quote}`)));
    }
    for (const source of evidence.sources) lines.push('', `原件 ${literal(source.id)}（${literal(source.kind)}），引用页 ${literal(source.evidence_pages.join('、') || '无')}。SHA-256 ${literal(source.sha256)}。 ${literal(source.digest_note)}`);
    const effects = summary.contrasts.filter(effect => effect.step_id === step.id);
    if (effects.length) {
      lines.push('',tableRow(['样品对','端点','报告值差','适用范围或未决项']), '| --- | --- | --- | --- |');
      for (const e of effects) lines.push(tableRow([`${e.control} → ${e.treatment}`,e.endpoint,
        e.reported_delta === null ? '无法计算' : `${e.reported_delta} ${e.unit}`,
        [e.controlled ? '论文内单因素对照' : '归因待核', ...e.within_reasons, ...e.cross_study_reasons].join('。')]));
    }
    notes('反证与数据冲突', evidence.counterevidence);
    notes('缺口与后续动作', [...evidence.gaps, ...evidence.next_actions]);
  }
  for (const [index, version] of (state.hypothesis_revisions ?? []).entries()) {
    lines.push('', `## 竞争假设第 ${index + 1} 版`, '', `系统假设，依据 ${literal(version.paper_id)} 的步骤 ${literal(version.step_id)}。`);
    for (const h of version.hypotheses) {
      lines.push('', `**${literal(h.statement)}**`, '', `假设编号 ${literal(h.hypothesis_id)}。`);
      notes('依据', h.evidence.map(a => `${a.sample_id} · ${a.endpoint} · ${a.source_id} p.${a.page}`));
      notes('本次修订参考的实测', (h.measurement_evidence ?? []).map(m => `${m.measurement_id} · ${m.metric} · SHA-256 ${m.raw_sha256}`));
      notes('预测', h.predicts.map(p => p.observable + '　' + p.expected));
      notes('可反驳结果', h.falsifiers.map(p => p.observation + '　' + p.outcome));
    }
    notes('区分条件', version.discrimination.pairs.map(p => p.explanation));
  }
  for (const measurement of state.measurements) {
    const {plan,result} = measurement;
    lines.push('', `## 测量 ${literal(measurement.id)}`, '', `计划条件　${literal(plan.conditions)}。协议　${literal(plan.protocol)}。`,
      '', `事前预测　${literal(plan.prediction.treatment)} 相对 ${literal(plan.prediction.control)}，${literal(plan.metric)} 方向 ${literal(plan.prediction.direction)}，容差 ${literal(plan.prediction.tolerance)} ${literal(plan.prediction.unit)}。`);
    if (result) lines.push('',`实验者回填　${literal(result.input.control)} 为 ${literal(result.input.control_value)} ${literal(result.input.unit)}，${literal(result.input.treatment)} 为 ${literal(result.input.treatment_value)} ${literal(result.input.unit)}。`,
      '',`实际条件　${literal(result.input.actual_conditions)}。实际协议　${literal(result.input.protocol)}。`,
      '',`${verdict[result.finding.verdict]}。${literal(result.finding.explanation)} 原件 SHA-256 ${literal(result.sha256)}。`);
    else lines.push('', '等待实验者回填。');
    const assessment = result?.hypothesis_assessment;
    if (assessment) {
      lines.push('',`冻结的假设版本　${literal(assessment.revision_id)}。以下判读针对事前预测，机制归因仍待验证。`);
      for (const outcome of assessment.hypotheses) {
        lines.push('',`${literal(outcome.statement)}　${verdict[outcome.prediction_verdict]}。${literal(outcome.reason)}`);
        notes('已登记的反驳条件',outcome.falsifiers.map(f => `${f.observation}　${f.outcome}　${{observed:'已观察到',not_observed:'本次未观察到',undetermined:'待核'}[f.status]}`));
      }
    }
    notes('登记与执行的偏差',(result?.deviations ?? []).map(d => `${d.field}：${d.planned} → ${d.observed}`));
    notes('使用相同原件的其他测量',result?.same_attachment_measurement_ids ?? []);
  }
  if (state.discovery) {
    lines.push('', '## 外部题录候选', '', `公开检索词　${literal(state.discovery.query)}`);
    for (const paper of state.discovery.result?.candidates ?? []) lines.push('', `${literal(paper.title)}　${publication(paper.doi)}`);
    if (!state.discovery.result?.candidates.length) lines.push('', literal(state.discovery.last_error ?? (state.discovery.result ? '本次没有新增题录候选' : '尚未执行外部检索')));
  }
  return lines.join('\n') + '\n';
}
