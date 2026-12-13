import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import { ExperimentStore } from './distillation/store.ts';
import { knowledgeStudyKey, loadKnowledgeCorpus, presentKnowledgeHits, searchKnowledge, type KnowledgeHit } from './knowledge-discovery.ts';
import { loadBoundKnowledgePages, registerKnowledgePageTool, type KnowledgePages } from './knowledge-pages.ts';
import { planKnowledgeQuestion, presentPlanEvidence, searchKnowledgePlan } from './knowledge-plan.ts';
import { checkTraceOriginals, traceKnowledgeHit, type TraceHit } from './knowledge-trace.ts';

async function fileVersion(path: string) {
  const info = await stat(path,{bigint:true}).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  return info ? [info.ino,info.size,info.mtimeNs].join(':') : '';
}

const discoveryInput = Type.Object({
  query: Type.String({minLength:1,maxLength:2000}), limit: Type.Optional(Type.Integer({minimum:1,maximum:12})),
  targets: Type.Optional(Type.Array(Type.Object({subject:Type.String({minLength:1}),evidence:Type.String({minLength:1})},
    {additionalProperties:false}),{minItems:1,maxItems:4})),
  paper_id:Type.Optional(Type.String({minLength:1})),source_kind:Type.Optional(Type.Union([Type.Literal('body'),Type.Literal('si')])),
},{additionalProperties:false});

type Context = Pick<ExtensionContext,'cwd'|'sessionManager'>;
const scope = (ctx: Context) => JSON.stringify([resolve(ctx.cwd),ctx.sessionManager?.getSessionId()]);
const automaticPageFailure = (error: unknown) => !!error && (
  (error as NodeJS.ErrnoException).code === 'ENOENT' || (error instanceof Error && /与.*(?:知识库|数据库).*不匹配|原页快照与当前知识库版本不符/.test(error.message))
);
type ViewHit = ReturnType<typeof presentKnowledgeHits>[number] | ReturnType<typeof presentPlanEvidence>[number];

/** A handle refers to one concrete, session-local results page, including its record revisions. */
export function registerKnowledgeTools(pi: Pick<ExtensionAPI,'registerTool'>, database: string, pagesFile?: string,
    options: {automaticPages?:boolean} = {}) {
  async function load(db: string, pagesPath?: string) {
    try { return {corpus:await loadKnowledgeCorpus(db,{pagesPath:pagesPath ?? ''}), pagesPath}; }
    catch (error) {
      if (!pagesPath || !options.automaticPages || !automaticPageFailure(error)) throw error;
      const corpus = await loadKnowledgeCorpus(db,{pagesPath:''});
      corpus.warnings.push('自动原页快照缺失或与当前工作库不匹配，本次使用库内已绑定的字段引文。');
      return {corpus,pagesPath:undefined};
    }
  }
  let cache: {key:string; value:ReturnType<typeof load>} | undefined;
  let pagesCache: {key:string; value:Promise<KnowledgePages>} | undefined;
  const packets = new Map<string,{scope:string; db:string; pagesPath?:string; hits:Map<string,TraceHit>}>();

  function pack<T extends {hits:KnowledgeHit[]}>(found: T, rows: ViewHit[], ctx: Context, db:string, pagesPath?:string) {
    const packet_id = randomUUID();
    const bindings = new Map<string,TraceHit>();
    const hits = rows.map((row,index) => {
      const evidence_id = 'evidence_id' in row ? row.evidence_id : 'E'+(index+1);
      const raw = found.hits.find(h => h.paper_id === row.paper_id && h.version === row.version && h.part === row.part &&
        h.source_id === row.source_id && h.page === row.page && h.sample_id === (row.sample_id ?? '') &&
        h.quotes.some(quote => quote.includes(row.quote)) &&
        (!('page_text_offset' in row) || row.page_text_offset === undefined ||
          row.page_text_offset === (h.page_text_offset ?? 0) + row.quote_offset));
      if (!raw) throw new Error('检索结果与显示的证据锚点不一致');
      bindings.set(evidence_id,{evidence_id, quote:row.quote, hit:raw,
        page_text_offset:'page_text_offset' in row ? row.page_text_offset : raw.page_text_offset});
      return 'evidence_id' in row ? row : {...row,evidence_id};
    });
    const record_refs = [...new Map([...bindings.values()].map(({hit})=>[JSON.stringify(hit.record_ref),hit.record_ref])).values()];
    packets.set(packet_id,{scope:scope(ctx),db,pagesPath,hits:bindings});
    if (packets.size > 12) packets.delete(packets.keys().next().value!);
    const details={...found,hits,record_refs,packet_id};
    return {content:[{type:'text' as const,text:JSON.stringify(details)}],details};
  }

  async function discover(input: Static<typeof discoveryInput>, ctx: Context, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const db = resolve(ctx.cwd,database), pagesPath = pagesFile ? resolve(ctx.cwd,pagesFile) : undefined;
    const paths = [db,db+'-wal',...(pagesPath ? [pagesPath] : [])];
    const key = JSON.stringify([paths,await Promise.all(paths.map(fileVersion))]);
    if (cache?.key !== key) cache = {key,value:load(db,pagesPath)};
    const current = cache;
    let result;
    try { result = await current.value; }
    catch (error) {if (cache === current) cache=undefined; throw error;}
    signal?.throwIfAborted();
    const plan = input.targets ? {query:input.query,targets:input.targets} : planKnowledgeQuestion(input.query);
    if (input.targets || (plan.targets.length>1 && plan.targets.length <= (input.limit ?? 8))) {
      const found = searchKnowledgePlan(result.corpus,plan,{limit:input.limit,paper_id:input.paper_id,source_kind:input.source_kind});
      const visible = presentPlanEvidence(found.hits);
      const target_coverage = plan.targets.map((target,index)=>{
        const matches = visible.filter(hit=>hit.target_indices.includes(index));
        return {target_index:index,subject:target.subject,
          candidate_evidence_ids:matches.map(hit=>hit.evidence_id),
          with_sample_fields:matches.filter(hit=>hit.sample_id && hit.fields.some(field=>field.status==='reported')).map(hit=>hit.evidence_id),
          candidate_studies:new Set(matches.map(hit=>{
            const raw = found.hits.find(item=>item.paper_id===hit.paper_id);
            return knowledgeStudyKey(raw ?? hit);
          })).size};
      });
      return pack({...found,target_coverage},visible,ctx,db,result.pagesPath);
    }
    const found = searchKnowledge(result.corpus,input.query,{limit:input.limit,paper_id:input.paper_id,source_kind:input.source_kind});
    return pack(found,presentKnowledgeHits(found.hits),ctx,db,result.pagesPath);
  }

  pi.registerTool({
    name:'discover_knowledge_evidence', label:'按知识问题找论文和出处',
    annotations:{readOnlyHint:true,openWorldHint:false},
    description:'按研究问题找可核查的论文和证据。多材料、多路线或比较题可按侧填写 targets，分别指出材料及所需证据。结果含 packet_id 和每条 evidence_id，将选中的编号交给 trace_knowledge_evidence 展开样品、工序和出处。',
    parameters:discoveryInput,
    execute:async (_id,input,signal,_progress,ctx) => discover(input,ctx,signal),
  });
  pi.registerTool({
    name:'trace_knowledge_evidence',label:'展开已发现的样品条件与原文',
    annotations:{readOnlyHint:true,openWorldHint:false},
    description:'使用同一次 discover_knowledge_evidence 的 packet_id 和 1–3 个 evidence_ids，逐篇展开原来命中的版本、来源、物理页、样品/祖先工序及条件的引文。PDF 页段仅在原句与库存字段对应时给出样品线索。for_sample 只用于单个结构化命中，检查该步骤是否来自所选样品祖先。',
    parameters:Type.Object({packet_id:Type.String({minLength:1}),evidence_ids:Type.Array(Type.String({minLength:1}),{minItems:1,maxItems:3,uniqueItems:true}),
      for_sample:Type.Optional(Type.String({minLength:1})),offset:Type.Optional(Type.Integer({minimum:0})),
      limit:Type.Optional(Type.Integer({minimum:1,maximum:12}))},{additionalProperties:false}),
    execute:async (_id,input,signal,_progress,ctx) => {
      signal?.throwIfAborted();
      const packet=packets.get(input.packet_id);
      if (!packet || packet.scope !== scope(ctx)) throw new Error('证据包已过期或来自其他会话，请重新运行知识检索');
      if (input.for_sample && input.evidence_ids.length !== 1) throw new Error('指定 for_sample 时请只展开一项命中');
      const selected=input.evidence_ids.map(id=>{
        const item=packet.hits.get(id);
        if (!item) throw new Error(`这次检索没有返回 ${id}；请查看同一 packet_id 中的 evidence_id`);
        return item;
      });
      const store=await ExperimentStore.openReadOnly(packet.db);
      try {
        const records = selected.map(item=>store.getReferencedPaper(item.hit.record_ref));
        let snapshot: KnowledgePages | undefined;
        if (packet.pagesPath) {
          const key=JSON.stringify([packet.pagesPath,packet.db,await fileVersion(packet.pagesPath),await fileVersion(packet.db),await fileVersion(packet.db+'-wal')]);
          if (pagesCache?.key !== key) pagesCache={key,value:loadBoundKnowledgePages(packet.pagesPath,packet.db)};
          const current=pagesCache;
          try {snapshot=await current.value;}
          catch(error) {
            if (pagesCache === current) pagesCache=undefined;
            if (!options.automaticPages || !automaticPageFailure(error)) throw error;
          }
        }
        const traced = selected.map((item,i)=>traceKnowledgeHit(records[i],item,snapshot,{
          for_sample:input.for_sample,offset:input.offset ?? 0,limit:input.limit ?? 6},signal));
        const traces = await checkTraceOriginals(ctx.cwd, records, traced, signal);
        const details={packet_id:input.packet_id,traces};
        return {content:[{type:'text',text:JSON.stringify(details)}],details};
      } finally {store.close();}
    },
  });
  if (pagesFile) registerKnowledgePageTool(pi,pagesFile,database);
  return {discover};
}
