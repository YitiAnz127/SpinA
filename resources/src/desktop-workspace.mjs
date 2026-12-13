import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ExperimentStore } from '../../src/distillation/store.ts';
import { openWorkspaceResearch, readWorkspaceResearch } from '../../src/research/workspace-store.ts';
import { extendInvestigation, runInvestigation, startInvestigation } from '../../src/research/investigation-runner.ts';
import { planMeasurement, recordMeasurement } from '../../src/research/investigation.ts';
import { investigationMarkdown } from '../../src/research/dossier.ts';

const working = 'data/distillation/spina.sqlite';
function text(value, label, max = 1500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`请填写${label}（最多 ${max} 字）`);
  return value.trim();
}
function paper(value) {
  if (!value) return undefined;
  if (typeof value !== 'string' || !/^[a-z\d_-]{1,80}$/i.test(value)) throw new Error('论文编号无效');
  return value;
}
function budget(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('文献篇数应为正整数');
  return value;
}
function detail(study, source) {
  return { study, source, report: investigationMarkdown(study) };
}

export function createResearchWorkspace(root) {
  const controller = new AbortController();
  const readers = new Set();
  let pending = Promise.resolve();
  const label = '项目工作库';
  async function perform(input, readOnly) {
    const { action } = input;
    controller.signal.throwIfAborted();
    if (action === 'start' && input.librarySource && input.librarySource !== 'work')
      throw new Error('这条引用来自其他知识库，请在项目工作库中重新选择论文。');
    if (!readOnly && !existsSync(resolve(root, working))) throw new Error('找不到项目工作库 data/distillation/spina.sqlite。');
    const store = readOnly ? await readWorkspaceResearch(root) : await openWorkspaceResearch(root);
    if (!store) {
      if (action === 'list') return { studies: [], total: 0, source: label };
      throw new Error('项目研究库中没有这项课题。');
    }
    let knowledge;
    try {
      if (action === 'list') {
        const page = store.pageInvestigations({ query: input.query, limit: input.limit ?? 100, offset: input.offset ?? 0 });
        return { studies: page.results, total: page.total, nextOffset: page.next_offset, source: label };
      }
      const study = action === 'start' ? null : store.getInvestigation(text(input.id, '课题编号', 100));
      const source = study?.database || working;
      const inWorkspace = resolve(root, source) === resolve(root, working);
      const sourceLabel = inWorkspace ? label : '其他知识库 · 仅查看历史记录';
      if (action === 'get') return detail(study, sourceLabel);
      if (action === 'export') return { name: 'SpinA-' + study.id + '.md', markdown: investigationMarkdown(study) };
      if (!inWorkspace) throw new Error('该课题来自其他知识库，请在原工作区继续研究');
      if (action === 'plan') {
        const next = planMeasurement(store, study.id, { metric: text(input.metric, '指标', 250), protocol: text(input.protocol, '测量方法'),
          conditions: text(input.conditions, '实验条件'), prediction: { control: text(input.control, '对照样品', 250),
            treatment: text(input.treatment, '处理样品', 250), unit: text(input.unit, '单位', 120),
            direction: input.direction, tolerance: input.tolerance } });
        return detail(next, sourceLabel);
      }
      if (action === 'measure') {
        if (typeof input.rawFile !== 'string' || !isAbsolute(input.rawFile)) throw new Error('请选择原始测量文件');
        const next = await recordMeasurement(store, study.id, text(input.stepId, '测量计划编号', 100), {
          control: text(input.control, '对照样品', 250), treatment: text(input.treatment, '处理样品', 250),
          unit: text(input.unit, '单位', 120), metric: text(input.metric, '指标', 250), protocol: text(input.protocol, '测量方法'),
          actual_conditions: text(input.actualConditions, '实际条件'), control_value: input.controlValue,
          treatment_value: input.treatmentValue, raw_file: input.rawFile,
        }, { signal: controller.signal });
        return detail(next, sourceLabel);
      }
      knowledge = await ExperimentStore.openReadOnly(resolve(root, source));
      let id = study?.id;
      if (action === 'start') {
        const paperId = paper(input.paperId);
        const ref = input.record_ref || (input.sourceVersion ? { paper_id: paperId, version: input.sourceVersion,
          revision: input.sourceRevision, verified_at: input.verifiedAt } : null);
        if (ref) {
          if (ref.paper_id !== paperId || !['verified', 'uncertain'].includes(ref.version))
            throw new Error('文献引用与所选论文不一致，请重新选择论文');
          const record = knowledge.getReferencedPaper(ref);
          if (knowledge.getPaper(paperId)?.verification_status !== record.verification_status)
            throw new Error('此论文另有当前优先版本，请打开当前版本后开始研究');
        }
        id = startInvestigation(store, knowledge, { question: text(input.question, '研究问题'),
          metric: text(input.metric, '研究指标', 250), formula: input.formula ? text(input.formula, '目标相化学式', 200) : undefined,
          paper_id: paperId, budget: budget(input.budget), database: source }).id;
      } else if (input.paperId || input.budget !== undefined || input.recheck) {
        extendInvestigation(store, knowledge, id, { paper_id: paper(input.paperId), budget: budget(input.budget), recheck: input.recheck === true });
      }
      try {
        const next = await runInvestigation(store, knowledge, root, id, { steps: 1, signal: controller.signal });
        return detail(next, sourceLabel);
      } catch (error) { throw new Error(`课题 ${id} 已保存。取证未完成：${error.message}`); }
    } finally { knowledge?.close(); store.close(); }
  }
  function research(input) {
    if (!input || !['list', 'get', 'export', 'start', 'resume', 'plan', 'measure'].includes(input.action))
      return Promise.reject(new Error('未知研究操作'));
    if (['list', 'get', 'export'].includes(input.action)) {
      const operation = perform(input, true);
      readers.add(operation);
      operation.then(() => readers.delete(operation), () => readers.delete(operation));
      return operation;
    }
    const operation = pending.then(() => perform(input, false));
    pending = operation.catch(() => {});
    return operation;
  }
  async function close() { controller.abort(); await Promise.allSettled([pending, ...readers]); }
  return { research, close };
}
