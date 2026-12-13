import { readQuantities } from './knowledge-quote.ts';

export interface VisibleEvidence {
  evidence_id?: string; paper_id: string; source_id: string; page: number; quote: string;
  sample?: string | null; sample_id?: string | null;
}
const locator = String.raw`((?:SPINA|NEW)-\d+)\s*\|\s*(src_\d+)\s*\|\s*p(\d+)`;
const brackets = new RegExp(`\\[\\s*${locator}(?:\\s*[,;，；、]\\s*${locator})*\\s*\\]`,'gi');
const key = (p:string,s:string,n:number) => `${p.toUpperCase()}|${s.toLowerCase()}|p${n}`;
const norm = (s:string) => s.normalize('NFKC').replace(/[−–]/g,'-');
const materialId = /[A-Za-z0-9][A-Za-z0-9@/_-]*/g;
function materialNames(text:string) {
  const tokens = (norm(text).match(materialId) ?? []).map(s=>s.replace(/^[-_/]+|[-_/]+$/g,''));
  return [...new Set(tokens.filter(s=> /\d/.test(s) && (s.match(/[A-Z]/g)?.length ?? 0)>=2 && !/^(?:SPINA|NEW)-/i.test(s)))];
}

/** Local comparison to the packet actually shown; no lookup of additional pages or ground truth. */
export function auditKnowledgeAnswer(question:string, answer:string, packet:readonly VisibleEvidence[]) {
  const pages = new Map<string,VisibleEvidence[]>();
  for (const hit of packet) {
    if (typeof hit?.paper_id !== 'string' || typeof hit.source_id !== 'string' || typeof hit.quote !== 'string' ||
        !Number.isSafeInteger(hit.page) || hit.page<1) throw Error('片段需要 paper_id、source_id、物理页码和 quote');
    const tag=key(hit.paper_id,hit.source_id,hit.page);
    const entries=pages.get(tag);
    if (entries) entries.push(hit); else pages.set(tag,[hit]);
  }
  const named = new Set(materialNames(question));
  const groups: {start:number;end:number;tags:string[]}[]=[];
  for (const match of answer.matchAll(brackets)) {
    const tags=[...match[0].matchAll(new RegExp(locator,'gi'))].map(m=>key(m[1],m[2],Number(m[3])));
    const prev=groups.at(-1);
    if (prev && /^[\s,，、;；/]*$/.test(answer.slice(prev.end,match.index))) {
      prev.end=match.index+match[0].length;
      prev.tags.push(...tags);
    } else groups.push({start:match.index,end:match.index+match[0].length,tags});
  }
  const clauses = [];
  let last=0;
  for (const group of groups) {
    const chunk=answer.slice(last,group.start);
    last=group.end;
    // A tag may follow sentence-ending punctuation. Check the associated final clause.
    const claim=(chunk.trim().replace(/[。；;]+$/u,'').split(/[。；;\n]/u).filter(s=>s.trim()).at(-1) ?? '').trim();
    const hits=group.tags.flatMap(t=>pages.get(t) ?? []);
    const issues=group.tags.filter(t=>!pages.has(t)).map(t=>({kind:'page_not_shown',detail:t}));
    if (hits.length && claim) {
      const availableIds=hits.map(h=>h.evidence_id?.toUpperCase()).filter(Boolean);
      for (const id of new Set(claim.match(/\bE[1-9]\d*\b/gi) ?? []))
        if (availableIds.length && !availableIds.includes(id.toUpperCase())) issues.push({kind:'excerpt_id_mismatch',detail:id});
      const literalNames=new Set(hits.flatMap(h=>materialNames([h.sample,h.sample_id,h.quote].filter(Boolean).join(' '))));
      for (const name of materialNames(claim))
        if (named.has(name) && !literalNames.has(name)) issues.push({kind:'sample_not_visible_at_tag',detail:name});
      const supported=hits.flatMap(h=>readQuantities(h.quote));
      for (const v of readQuantities(claim)) {
        const matches = supported.filter(q => q.normalized[0]===v.normalized[0] && Math.abs(q.normalized[1]-v.normalized[1])<1e-7);
        if (!matches.length)
          issues.push({kind:'quantity_not_visible_at_tag',detail:v.raw});
        else if (!v.qualified && matches.every(q=>q.qualified))
          issues.push({kind:'source_quantity_qualified_or_rate',detail:v.raw});
      }
    }
    clauses.push({tags:group.tags,claim,issues,shared_citation_scope:group.tags.length>1});
  }
  const flagged = clauses.filter(c=>c.issues.length).length;
  return {status:!clauses.length?'no_page_tags':flagged?'review_suggested':'no_checked_difference',checked_tags:groups.reduce((n,g)=>n+g.tags.length,0),flagged_groups:flagged,clauses,
    scope:'只比对标记前的陈述与该页实际返回的候选片段。标出的推导、否定句或其他可用证据需人工核读。未发现差异不代表全部论断成立。'};
}
