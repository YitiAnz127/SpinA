import { resolve } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ExperimentStore } from './distillation/store.ts';
import { ResearchStore } from './research/store.ts';
import { openWorkspaceResearch, readWorkspaceResearch } from './research/workspace-store.ts';
import { investigationMarkdown } from './research/dossier.ts';
import { planMeasurement, type Investigation } from './research/investigation.ts';
import { extendInvestigation, runInvestigation, startInvestigation } from './research/investigation-runner.ts';
import { investigationReport, studySynthesisReport } from './research/investigation-report.ts';
import { synthesizeInvestigation } from './research/study-synthesis.ts';

const text = Type.String({ minLength: 1 });
const quota = Type.Integer({ minimum: 1 });
const database = Type.Optional(Type.Union([Type.Literal('working'), Type.Literal('demo')]));
const samples = Type.Optional(Type.Array(text, { uniqueItems: true }));
const prediction = Type.Object({ control: text, treatment: text,
  direction: Type.Union([Type.Literal('increase'), Type.Literal('decrease'), Type.Literal('within_tolerance')]),
  unit: text, tolerance: Type.Number({ minimum: 0 }) }, { additionalProperties: false });
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const response = (state: Investigation) => ({ content: [{ type: 'text' as const, text: investigationReport(state) }], details: state });

async function withCampaignStores<T>(root: string, source: string | undefined, work: (r: ResearchStore, k: ExperimentStore) => Promise<T>, id?: string) {
  const research = await openWorkspaceResearch(root);
  try {
    const saved = !source && id ? research.getInvestigation(id).database : undefined;
    const path = source === 'demo' ? 'data/demo/spina.sqlite' : saved;
    const knowledge = path ? await ExperimentStore.openReadOnly(resolve(root, path)) : await ExperimentStore.openExisting(root);
    if (!knowledge) throw new Error('工作制备库不存在，可选择 database=demo 使用演示库');
    try { return await work(research, knowledge); } finally { knowledge.close(); }
  } finally { research.close(); }
}

export function registerInvestigationTools(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'start_research_investigation', label: '开始自主科研课题',
    description: '建立一个持续保存的尖晶石研究课题并自动读取候选论文原件。提供种子论文或确定计量式；同时提供则按组成续查相关论文。研究范围和指标来自用户问题。预测数值方向时须明确相应的样品对、容差和单位。',
    parameters: Type.Object({ question: text, metric: text, paper_id: Type.Optional(text), formula: Type.Optional(text), samples,
      factor: Type.Optional(Type.String({ minLength: 1, description: '问题要检验的制备变量，例如 temperature、atmosphere 或记录中的变量名' })),
      min_studies: Type.Optional(Type.Integer({ minimum: 1, description: '所需不同文献来源数。跨文复核通常至少 2，计入来源需要可比的测量协议和因素对照。' })),
      discovery_query: Type.Optional(Type.String({ minLength: 1, description: '用户允许联网时提供的公开主题词，只有本地来源用尽仍缺证据时才提交 Crossref。' })),
      prediction: Type.Optional(prediction), budget: Type.Optional(quota), steps: Type.Optional(quota), database }, { additionalProperties: false }),
    annotations: write, executionMode: 'sequential',
    execute: (_callId, p, signal, _update, ctx) => withCampaignStores(ctx.cwd, p.database, async (research, knowledge) => {
      const state = startInvestigation(research, knowledge, { ...p, database: p.database === 'demo' ? 'data/demo/spina.sqlite' : undefined });
      try { return response(await runInvestigation(research, knowledge, ctx.cwd, state.id, { steps: p.steps, signal })); }
      catch (error) { throw new Error(`课题 ${state.id}：${error instanceof Error ? error.message : error}`, { cause: error }); }
    }),
  });
  pi.registerTool({
    name: 'resume_research_investigation', label: '继续自主科研课题',
    description: '沿已冻结的修订版和预算恢复。可补充具体论文及其样品；提高总预算只在用户要求时使用。记录跨论文候选的独立结果。',
    parameters: Type.Object({ id: text, paper_id: Type.Optional(text), samples, recheck: Type.Optional(Type.Boolean()), budget: Type.Optional(quota), steps: Type.Optional(quota), database }, { additionalProperties: false }),
    annotations: write, executionMode: 'sequential',
    execute: (_callId, p, signal, _update, ctx) => withCampaignStores(ctx.cwd, p.database, async (research, knowledge) => {
      if (p.samples && !p.paper_id) throw new Error('添加样品需要指定新增论文');
      if (p.paper_id || p.budget !== undefined || p.recheck) extendInvestigation(research, knowledge, p.id, p);
      return response(await runInvestigation(research, knowledge, ctx.cwd, p.id, { steps: p.steps, signal }));
    }, p.id),
  });
  pi.registerTool({
    name: 'get_research_investigation', label: '查看科研课题与证据',
    description: '按编号查看研究课题。view=synthesis 比较文献来源与测量协议，view=report 返回完整 Markdown。指定 step_id 可查原文引文与端点。省略 id 时可按问题、材料化学式、状态和页码查找课题。',
    parameters: Type.Object({ id: Type.Optional(text), step_id: Type.Optional(text), sample_id: Type.Optional(text),
      view: Type.Optional(Type.Union([Type.Literal('synthesis'), Type.Literal('report')])),
      query: Type.Optional(text), status: Type.Optional(text), limit: Type.Optional(Type.Integer({minimum:1,maximum:100})),
      offset: Type.Optional(Type.Integer({minimum:0})) }, { additionalProperties: false }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    execute: async (_callId, p, _signal, _update, ctx) => {
      const store = await readWorkspaceResearch(ctx.cwd);
      try {
        if (p.id && [p.query,p.status,p.limit,p.offset].some(value => value !== undefined)) throw new Error('列表筛选项仅用于查找课题');
        if (p.view && (!p.id || p.step_id || p.sample_id)) throw new Error('综合和报告视图只需要课题编号');
        if (p.step_id && !p.id || p.sample_id && !p.step_id) throw new Error('样品详情需要课题与步骤编号');
        if (p.id) {
          if (!store) throw new Error('尚未建立研究课题');
          const state = store.getInvestigation(p.id);
          if (p.view === 'report') return { content: [{ type: 'text' as const, text: investigationMarkdown(state) }], details: {id:state.id,revision:state.revision} };
          if (p.view === 'synthesis') {
            const summary = synthesizeInvestigation(state);
            return { content: [{ type: 'text' as const, text: studySynthesisReport(summary) }], details: summary };
          }
          if (!p.step_id) return response(state);
          const step = state.steps.find(item => item.id === p.step_id);
          if (!step?.result) throw new Error('指定步骤尚无可查看的取证结果');
          const evidence = step.result.evidence;
          if (p.sample_id && !evidence.sample_ids.includes(p.sample_id)) throw new Error('本步骤中没有此样品');
          const data = { step_id: step.id, record_ref: evidence.record_ref, sources: evidence.sources,
            observations: evidence.observations.filter(row => !p.sample_id || row.sample_id === p.sample_id),
            contrasts: evidence.contrasts.filter(pair => !p.sample_id || pair.control === p.sample_id || pair.treatment === p.sample_id),
            counterevidence: evidence.counterevidence, gaps: evidence.gaps };
          return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: data };
        }
        const listing = store ?? ResearchStore.inMemory();
        try {
          const page = listing.pageInvestigations({query:p.query,status:p.status,limit:p.limit,offset:p.offset});
          return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], details: page };
        } finally { if (!store) listing.close(); }
      } finally { store?.close(); }
    },
  });
  pi.registerTool({
    name: 'plan_research_measurement', label: '登记下一项测量及其预测',
    description: '为已有研究课题登记区分性测量的样品对、条件、协议和事前预测。实际测量完成后由研究者通过 CLI 提交读数和原始文件。',
    parameters: Type.Object({ id: text, metric: text, protocol: text, conditions: text, prediction, hypothesis_id: Type.Optional(text),
      request_id: Type.Optional(text) }, { additionalProperties: false }),
    annotations: write, executionMode: 'sequential',
    execute: async (_callId, p, _signal, _update, ctx) => {
      const store = await openWorkspaceResearch(ctx.cwd);
      try { return response(planMeasurement(store, p.id, p)); } finally { store.close(); }
    },
  });
  pi.registerCommand('research', {
    description: '启动或继续自主科研课题：/research 问题，或 /research 继续 inv_…',
    handler: async (args, ctx) => {
      if (!args.trim()) { ctx.ui.notify('输入 /research 加研究问题；继续已有课题时输入课题编号。', 'info'); return; }
      pi.sendUserMessage('用户已启动 SpinA 自主科研模式。先定位研究对象和可观测指标，再用 start_research_investigation 建立并执行课题；已有编号使用 get/resume 工具。若要解释机理或设计区分实验，按已返回的原文锚点用 revise_research_hypotheses 登记可反驳的竞争解释。报告引用、反证、课题编号和下一步。\n' + args.trim());
    },
  });
}
