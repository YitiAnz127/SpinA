import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { loadKnowledgeCorpus, presentKnowledgeHits, searchKnowledge } from './knowledge-discovery.ts';
import { registerKnowledgePageTool } from './knowledge-pages.ts';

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
    description:'用户给出研究问题但没有论文编号时优先调用。按材料、工艺与实验现象检索不同论文、具体样品或原页片段。每条返回正文或 SI 的来源编号和页码，可带已发现的 paper_id 深入。结果是相关候选；不得由排名推断因果或总体最佳。',
    parameters:Type.Object({query:Type.String({minLength:1,maxLength:2000}),limit:Type.Optional(Type.Integer({minimum:1,maximum:12})),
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
      const found = searchKnowledge(corpus,input.query,{limit:input.limit,paper_id:input.paper_id,source_kind:input.source_kind});
      const details = {...found,hits:presentKnowledgeHits(found.hits)};
      return {content:[{type:'text' as const,text:JSON.stringify(details)}],details};
    },
  });
  if (pagesFile) registerKnowledgePageTool(pi, pagesFile, database);
}
