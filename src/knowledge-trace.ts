import { preparationFields } from './distillation/evidence.ts';
import { preparationChain } from './distillation/preparation.ts';
import { preparationVariables, type Evidence } from './distillation/schema.ts';
import type { PublishedRecord } from './distillation/store.ts';
import { knowledgeFieldPart, type KnowledgeHit } from './knowledge-discovery.ts';
import { readKnowledgePage, type KnowledgePages } from './knowledge-pages.ts';
import { checkKnowledgeQuote } from './knowledge-quote.ts';
import { resolvePaperFile } from './distillation/documents.ts';
import { sourceVersion } from './distillation/source-version.ts';

export interface TraceHit {
  evidence_id: string;
  quote: string;
  page_text_offset?: number;
  hit: KnowledgeHit;
}

type Source = PublishedRecord['sources'][number];
const compact = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();

function locate(snapshot: KnowledgePages | undefined, paperId: string, file: Source | undefined, ref: Evidence) {
  if (!file) return {status: 'unknown_source'};
  if (!Number.isSafeInteger(ref.page) || ref.page<1 || ref.page>file.page_count) return {status:'invalid_page'};
  if (!snapshot) return {status: 'stored_only'};
  const page = snapshot.bySource.get(JSON.stringify([paperId, file.id]))?.get(ref.page);
  if (!page) return {status: 'page_unavailable'};
  if (file.path !== page.path || file.kind !== page.source_kind || (file.sha256 && file.sha256 !== page.sha256)) {
    return {status: 'source_changed'};
  }
  if (compact(ref.quote).replace(/\s/g,'').length < 8) return {status: 'quote_too_short'};
  const check = checkKnowledgeQuote(snapshot, {paper_id: paperId, source_id: file.id, page: ref.page, quote: ref.quote});
  return 'start' in check ? {status: check.status, sha256: page.sha256, start: check.start, end: check.end}
    : {status: check.status, sha256: page.sha256};
}

/** Expand what a returned hit can actually support, using the revision and file that produced it. */
export function traceKnowledgeHit(record: PublishedRecord, item: TraceHit, snapshot: KnowledgePages | undefined,
    options: {for_sample?: string; offset: number; limit: number}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const h = item.hit;
  const source = record.sources.find(s => s.id === h.source_id);
  if (!source || source.path !== h.source_path || source.kind !== h.source_kind || h.page < 1 || h.page > source.page_count) {
    throw new Error('命中的文件绑定或页码已变化，请重新检索');
  }
  const anchor = {source_id:source.id, page:h.page, quote:item.quote};
  const located = locate(snapshot, h.paper_id, source, anchor);
  const page = snapshot?.bySource.get(JSON.stringify([h.paper_id,source.id]))?.get(h.page);
  const offset = item.page_text_offset ?? located.start;
  const needsWindow = h.part === 'pdf_passage' || located.status !== 'quote_located';
  const window = needsWindow && snapshot && page && located.status !== 'source_changed' ? readKnowledgePage(snapshot,{
    paper_id:h.paper_id, source_id:source.id, page:h.page,
    ...(located.status === 'quote_located' && offset !== undefined && offset < page.text.length
      ? {offset:Math.max(0,offset-180)} : {query:item.quote}),
  }) : null;
  const base = {
    evidence_id: item.evidence_id, paper: record.paper, record_ref: h.record_ref,
    source: {id:source.id, kind:source.kind, path:source.path, sha256:source.sha256 ?? located.sha256, physical_page:h.page},
    citation: `[${h.paper_id}|${source.id}|p${h.page}]`, excerpt_seen: item.quote, page_check: located,
    page_window:window, window_selection:window ? (located.status === 'quote_located' ? 'matched_quote' : 'keyword_context_only') : null,
  };
  if (h.part === 'pdf_passage') {
    if (options.for_sample) throw new Error('原页段落没有已绑定的样品。请先从返回的库内原句匹配或论文样品记录核对。');
    const passage = compact(item.quote);
    // Only suggest stored sample fields when their saved quotation is actually visible on this very page.
    const candidates = record.draft.samples.flatMap(s => preparationFields(s).flatMap(f => {
      const ref = f.fact.evidence.find(e => e.source_id === source.id && e.page === h.page &&
        compact(e.quote).length >= 24 && passage.includes(compact(e.quote)));
      return ref ? [{sample_id:s.local_id, sample:s.name, field_path:f.field_path, raw:f.fact.raw, unit:f.fact.unit,
        status:f.fact.status, quote:ref.quote}] : [];
    }));
    return {...base, binding:'page_passage', sample_id:null,
      matching_stored_fields:candidates.slice(options.offset, options.offset+options.limit), total_fields:candidates.length,
      next_offset:options.offset+options.limit < candidates.length ? options.offset+options.limit : null};
  }

  const selectedSample = options.for_sample ?? h.sample_id;
  const chain = preparationChain(record.draft, selectedSample, signal);
  const owner = chain.find(s => s.local_id === h.sample_id);
  if (!owner) throw new Error('命中的字段所属样品不在目标样品及其共用祖先中，请核对样品分支');
  const prefix = `samples.${owner.local_id}.${h.part}`;
  const fields = preparationFields(owner).filter(f => knowledgeFieldPart(owner.local_id,f) === h.part);
  const atAnchor = (e: Evidence) => e.source_id === h.source_id && e.page === h.page && h.quotes.includes(e.quote);
  const seen = compact(item.quote);
  const hasShownQuote = (e: Evidence) => {
    if (!atAnchor(e)) return false;
    const saved = compact(e.quote);
    return saved.includes(seen) || seen.includes(saved);
  };
  if (!fields.some(f => f.fact.evidence.some(hasShownQuote))) throw new Error('已返回的引文与当前工序字段不一致，请重新检索');
  const priority = (e: Evidence) => hasShownQuote(e) ? 0 : atAnchor(e) ? 1 : 2;
  const fieldPriority = (f: typeof fields[number]) => Math.min(3,...f.fact.evidence.map(priority));
  fields.sort((a,b)=>fieldPriority(a)-fieldPriority(b));
  const citations: {id:string;citation:string|null;source_id:string;source_kind?:string;source_path?:string;physical_page:number;quote:string;
    location?:string;basis?:string;page_check:ReturnType<typeof locate>}[] = [];
  const presented = [];
  const quoteKey = (e: Evidence) => JSON.stringify([e.source_id,e.page,e.quote,e.location,e.basis]);
  const used = new Map<string,string>();
  let quoteChars = 0;
  for (const {field_path,fact} of fields.slice(options.offset, options.offset+options.limit)) {
    const refs = [...fact.evidence].sort((a,b)=>priority(a)-priority(b));
    const extraChars = refs.slice(0,2).reduce((sum,e) => sum+(used.has(quoteKey(e)) ? 0 : e.quote.length),0);
    if (presented.length && quoteChars+extraChars > 3200) break;
    const citation_ids = refs.slice(0,2).map(ref => {
      const key = quoteKey(ref);
      const found = used.get(key);
      if (found) return found;
      const file = record.sources.find(s=>s.id===ref.source_id);
      const id = 'C'+(citations.length+1);
      const check = locate(snapshot,h.paper_id,file,ref);
      const tag = check.status === 'unknown_source' || check.status === 'invalid_page' ? null : `[${h.paper_id}|${ref.source_id}|p${ref.page}]`;
      citations.push({id,citation:tag,source_id:ref.source_id,source_kind:file?.kind,source_path:file?.path,physical_page:ref.page,
        quote:ref.quote,location:ref.location,basis:ref.basis,page_check:check});
      used.set(key,id);
      quoteChars += ref.quote.length;
      return id;
    });
    presented.push({field_path, raw:fact.raw, value:fact.value, unit:fact.unit, status:fact.status, note:fact.note,
      has_recorded_content:fact.raw !== null || fact.value !== null || Boolean(fact.note.trim()) || refs.length>0 || fact.status !== 'not_reported',
      matches_shown_excerpt:refs.some(hasShownQuote), citation_ids, other_references:Math.max(0,refs.length-2)});
  }
  const step = owner.steps.find(s => 'steps.'+s.local_id === h.part);
  const issues = record.verification.issues.filter(i => i.resolution_status !== 'resolved' &&
    (i.sample_local_id === null || chain.some(s => s.local_id === i.sample_local_id)));
  return {...base, binding:owner.local_id === selectedSample ? 'sample_record' : 'shared_ancestor_record',
    selected_sample_id:selectedSample, owner_sample_id:owner.local_id, owner_sample:owner.name, part:h.part,
    step:step && {id:step.local_id, operation:step.operation.raw ?? step.operation.value, status:step.operation.status,
      field_path:prefix+'.operation', source_pages:step.operation.evidence.slice(0,3).map(e=>({source_id:e.source_id,physical_page:e.page})),
      material_refs:step.material_refs}, sample_chain:chain.map(s=>({id:s.local_id,name:s.name,shared_from:s.shared_from,notes:s.unresolved_questions,
        ...(owner.local_id !== selectedSample && {local_steps:s.steps.map(st=>st.local_id),
          variables:preparationVariables(s).map(v=>({name:v.name,raw:v.fact.raw,status:v.fact.status,unit:v.fact.unit}))})})),
    ...(owner.local_id !== selectedSample && {inheritance_note:'这些条件来自共用祖先。子样品的变量、分支替换与论文说明决定适用范围。'}),
    paper_notes:record.draft.notes.slice(0,3), total_paper_notes:record.draft.notes.length,
    open_issues:issues.slice(0,4).map(i=>({field:i.field_path,value:i.current_value,proposed_correction:i.proposed_correction})),
    total_open_issues:issues.length, fields:presented,citations,total_fields:fields.length,
    next_offset:options.offset+presented.length < fields.length ? options.offset+presented.length : null};
}

/** Check the original PDFs behind the returned anchors once per trace request.
 * The page match and the current file match are independent observations. */
export async function checkTraceOriginals(root:string, records:readonly PublishedRecord[],
    traces:readonly ReturnType<typeof traceKnowledgeHit>[], signal?:AbortSignal) {
  const files = new Map<string,ReturnType<typeof sourceVersion>>();
  async function check(path:string | undefined, expected:string | undefined) {
    if (!path) return 'unknown_source';
    try {
      let actual = files.get(path);
      if (!actual) {
        actual = resolvePaperFile(root,path).then(file=>sourceVersion(root,file.path,signal));
        files.set(path,actual);
      }
      const current = await actual;
      return !expected ? 'original_unpinned' : current.sha256===expected ? 'original_matched' : 'original_changed';
    } catch (error) {
      signal?.throwIfAborted();
      return (error as NodeJS.ErrnoException).code==='ENOENT' ? 'original_missing' : 'original_unreadable';
    }
  }
  return Promise.all(traces.map(async (trace,index) => {
    const original_check = await check(trace.source.path,trace.source.sha256);
    const current = {...trace,source:{...trace.source,original_check}};
    if (!('citations' in trace) || !trace.citations) return current;
    return {...current,citations:await Promise.all(trace.citations.map(async citation => {
      const source = records[index].sources.find(item=>item.id===citation.source_id);
      return {...citation,original_check:await check(citation.source_path,source?.sha256 ?? citation.page_check.sha256)};
    }))};
  }));
}
