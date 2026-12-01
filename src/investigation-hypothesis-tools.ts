import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { InvestigationHypothesesSchema, reviseInvestigationHypotheses } from './research/investigation-hypotheses.ts';
import { openWorkspaceResearch } from './research/workspace-store.ts';

export function registerInvestigationHypothesisTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'revise_research_hypotheses', label: '根据原文修订竞争假设',
    description: '为指定课题中一个已读取原文的步骤提交 2–4 条竞争解释。用该步骤实际返回的 sample_id、source_id、page 和 endpoint 引证，正文与表格有矛盾时可引用冲突页。为每条解释给出预测与可反驳结果。返回修订历史和区分性观察。',
    parameters: Type.Object({ id: Type.String({ minLength: 1 }), ...InvestigationHypothesesSchema.properties }, { additionalProperties: false }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, executionMode: 'sequential',
    execute: async (_callId, { id, ...input }, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const store = await openWorkspaceResearch(ctx.cwd);
      try {
        signal?.throwIfAborted();
        const state = reviseInvestigationHypotheses(store, id, input);
        const revisions = (state.hypothesis_revisions ?? []).map(item => ({
          id: item.id, step_id: item.step_id, paper_id: item.paper_id, provenance: item.provenance,
          hypotheses: item.hypotheses.map(hypothesis => ({ id: hypothesis.hypothesis_id, statement: hypothesis.statement })),
          discrimination: item.discrimination,
        }));
        return { content: [{ type: 'text' as const, text: JSON.stringify({ id, revision: state.revision, hypothesis_revisions: revisions }) }], details: state };
      } finally { store.close(); }
    },
  });
}
