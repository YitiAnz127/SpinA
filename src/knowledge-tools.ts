import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { loadKnowledgeCorpus, presentKnowledgeHits, searchKnowledge } from './knowledge-discovery.ts';
import { registerKnowledgePageTool } from './knowledge-pages.ts';
import { presentPlanEvidence, searchKnowledgePlan } from './knowledge-plan.ts';

async function fileVersion(path: string) {
  const info = await stat(path,{bigint:true}).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  return info ? [info.ino,info.size,info.mtimeNs].join(':') : '';
}

/** Keep one read-only index per tool session; source writes, replacements and WAL changes invalidate it. */
export function registerKnowledgeTools(pi: Pick<ExtensionAPI,'registerTool'>, database: string, pagesFile?: string) {
  let cache: {key: string; corpus: ReturnType<typeof loadKnowledgeCorpus>} | undefined;
  pi.registerTool({
    name:'discover_knowledge_evidence', label:'按知识问题找论文和出处',
    annotations:{readOnlyHint:true, openWorldHint:false},
    description:'按研究问题找可核查的论文和证据。多材料、多路线或比较题请填写 targets：每侧给 subject（材料、结构、应用或路线）和 evidence（需核实的温度、性能、样品对照等）。系统分别找文献，再在各篇中找对应证据。每条附目标序号、来源和页码。',
    parameters:Type.Object({query:Type.String({minLength:1,maxLength:2000}),limit:Type.Optional(Type.Integer({minimum:1,maximum:12})),
      targets:Type.Optional(Type.Array(Type.Object({subject:Type.String({minLength:1}),evidence:Type.String({minLength:1})},
        {additionalProperties:false}),{minItems:1,maxItems:4})),
      paper_id:Type.Optional(Type.String({minLength:1})),source_kind:Type.Optional(Type.Union([Type.Literal('body'),Type.Literal('si')]))},{additionalProperties:false}),
    execute:async (_id,input,signal,_progress,ctx) => {
      signal?.throwIfAborted();
      const db = resolve(ctx.cwd,database), pagesPath = pagesFile ? resolve(ctx.cwd,pagesFile) : undefined;
      const paths = [db, db+'-wal', ...(pagesPath ? [pagesPath] : [])];
      const key = JSON.stringify([paths,await Promise.all(paths.map(fileVersion))]);
      if (cache?.key !== key) cache = {key,corpus:loadKnowledgeCorpus(db,{pagesPath})};
      const current = cache;
      let corpus;
      try { corpus = await current.corpus; }
      catch (error) { if (cache === current) cache = undefined; throw error; }
      signal?.throwIfAborted();
      if (input.targets) {
        const found = searchKnowledgePlan(corpus, {query:input.query, targets:input.targets}, {
          limit:input.limit, paper_id:input.paper_id, source_kind:input.source_kind });
        const details = {...found, hits:presentPlanEvidence(found.hits)};
        return {content:[{type:'text' as const,text:JSON.stringify(details)}],details};
      }
      const found = searchKnowledge(corpus,input.query,{limit:input.limit,paper_id:input.paper_id,source_kind:input.source_kind});
      const details = {...found,hits:presentKnowledgeHits(found.hits)};
      return {content:[{type:'text' as const,text:JSON.stringify(details)}],details};
    },
  });
  if (pagesFile) registerKnowledgePageTool(pi, pagesFile, database);
}
