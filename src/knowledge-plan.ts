import {
  knowledgeConcepts, knowledgeConceptCounts, knowledgeStudyKey, knowledgeTerms, searchKnowledge,
  type KnowledgeCorpus, type KnowledgeHit,
} from './knowledge-discovery.ts';

export type KnowledgeTarget = { subject: string; evidence: string };
export type KnowledgePlan = { query: string; targets: KnowledgeTarget[] };
type Strategy = 'flat' | 'scoped';
type PlanHit = KnowledgeHit & { target_index: number; target_indices: number[]; target: string; evidence_need: string };
type Document = KnowledgeCorpus['documents'][number];

/** Find as many distinct studies as possible without substituting weak matches.
 * The target mask is at most four bits. A study can fill at most one target. */
export function chooseDistinctStudyLeads(lists: readonly (readonly Pick<KnowledgeHit,'doi'|'paper_id'|'score'>[])[]) {
  const eligible = new Map<string,{target:number;index:number;quality:number}[]>();
  for (const [target,list] of lists.entries()) {
    if (!list.length) continue;
    const top = list[0].score;
    const seen = new Set<string>();
    for (const [index,hit] of list.entries()) {
      if (hit.score < 0.8*top) continue;
      const study = knowledgeStudyKey(hit);
      if (seen.has(study)) continue;
      seen.add(study);
      const choice = {target,index,quality:top>0 ? hit.score/top : 1};
      const entries = eligible.get(study);
      if (entries) entries.push(choice);
      else eligible.set(study,[choice]);
    }
  }
  type PickSet = {indices:number[]; count:number; quality:number};
  let states = new Map<number,PickSet>([[0,{indices:lists.map(()=>0),count:0,quality:0}]]);
  for (const entries of eligible.values()) {
    const next = new Map(states);
    for (const [mask,previous] of states) for (const {target,index,quality} of entries) {
      const bit = 1 << target;
      if (mask & bit) continue;
      const score = previous.quality+quality;
      if ((next.get(mask|bit)?.quality ?? -1) >= score) continue;
      const indices = [...previous.indices];
      indices[target] = index;
      next.set(mask|bit,{indices,count:previous.count+1,quality:score});
    }
    states = next;
  }
  return [...states.values()].reduce((a,b)=>b.count>a.count || (b.count===a.count && b.quality>a.quality) ? b : a).indices;
}

/** Explicit targets can also come from the model. Keep an ambiguous unsplit question intact. */
export function planKnowledgeQuestion(query: string): KnowledgePlan {
  const clauses = query.trim().split(/[，,；;。？?\n]|\.(?=\s+(?:please|report|give|what|which|how|state|compare)\b)|(?=再(?:找|查|举)|\bthen\s+(?:find|look for|identify)\b)/iu)
    .map(s => s.trim()).filter(Boolean);
  const [head = '', ...rest] = clauses;
  const explicitStart = /^(?:(?:先|首先)(?:找|查|举)(?:到|出)?\s*|first\s+(?:find|look for|identify)\s+)/iu;
  const explicitNext = /^(?:(?:再|另(?:外)?)(?:找|查|举)(?:到|出)?\s*|then\s+(?:find|look for|identify)\s+)/iu;
  const classifier = /^一(?:个|项|篇|条|例|种|组)\s*/u;
  const enumerator = /^(?:找|查|举)(?:到|出)?\s*(?=一(?:个|项|篇|条|例|种|组))/u;
  const second = clauses.findIndex((s,i) => i > 0 && explicitNext.test(s));
  if (second > 0) {
    const first = clauses.slice(0,second).reverse().find(s=>explicitStart.test(s) || enumerator.test(s));
    if (first) {
      const a = first.replace(explicitStart,'').replace(enumerator,'').replace(classifier,'').trim();
      const b = clauses[second].replace(explicitNext,'').replace(classifier,'').trim();
      const shared = clauses.slice(second + 1).join('，');
      if (a && b) return {query,targets:[a,b].map(subject=>({subject,evidence:shared || subject}))};
    }
  }
  const goal = rest.filter(Boolean).join('，').trim();
  const contrast = /比较|对比|分别|两种|各自|compare|versus|\bvs\b/iu.test(query);
  const subjects = head.replace(/^(?:请)?(?:比较|对比)\s*|^compare\s+/iu, '')
    .split(/与|以及|和|\s+(?:versus|vs\.?|and)\s+/iu).map(part => part.trim()).filter(Boolean);
  if (contrast && goal && subjects.length >= 2 && subjects.length <= 4) {
    return { query, targets: subjects.map(subject => ({ subject, evidence: goal })) };
  }
  return { query, targets: [{ subject: query.trim(), evidence: goal || query.trim() }] };
}

type Paper = { docs: Document[]; heading: Set<string>; samples: Set<Set<string>>; indexedFeatures: Set<string> };
const indexed = new WeakMap<KnowledgeCorpus, Map<string, Paper>>();
function paperIndex(corpus: KnowledgeCorpus) {
  const existing = indexed.get(corpus);
  if (existing) return existing;
  const papers = new Map<string, Paper>();
  for (const doc of corpus.documents) {
    const hit = doc.hit;
    let paper = papers.get(hit.paper_id);
    if (!paper) {
      const heading = new Set([...knowledgeTerms(hit.title), ...knowledgeConcepts(hit.title)]);
      paper = { docs: [], heading, samples:new Set(), indexedFeatures:new Set(heading) };
      papers.set(hit.paper_id, paper);
    }
    paper.docs.push(doc);
    if (doc.sampleIdentity) {
      if (!paper.samples.has(doc.sampleIdentity)) {
        paper.samples.add(doc.sampleIdentity);
        for (const word of doc.sampleIdentity) paper.indexedFeatures.add(word);
      }
      for (const feature of doc.local) paper.indexedFeatures.add(feature);
    }
  }
  indexed.set(corpus, papers);
  return papers;
}

// Retrieval cues only. A matched unit or section word never becomes a reported fact.
const evidenceCues = [
  { request: /温度|temperature|how hot/iu, support: /(?:°|℃)\s*[CF]?|\d\s*K\b/iu },
  { request: /时长|时间|多久|duration|time|how long/iu, support: /\d\s*(?:h\b|hr|hours?|min\b|minutes?|s\b|seconds?|d\b|days?)|overnight/iu },
  { request: /气氛|气体|atmosphere|gas/iu, support: /\b(?:air|argon|vacuum|nitrogen|oxygen|inert|helium|Ar|N2|O2|H2)\b/iu },
  { request: /过电位|电压|overpotential|voltage|potential/iu, support: /\d\s*m?V\b/u },
  { request: /带隙|band[ -]?gap/iu, support: /\d\s*eV\b/iu },
  { request: /电流|current/iu, support: /\d\s*(?:[mµμ]?A)(?:\b|\s*cm)/u },
  { request: /收率|产率|效率|转化率|yield|efficiency|conversion/iu, support: /\d\s*%|\bmol(?:es?)?\b/iu },
  { request: /形貌|形状|morpholog|shape/iu, support: /\b(?:cubes?|spheres?|spherical|rod[- ]shaped|nanorods?|nanosheets?|octahedr\w*|microspheres?)\b/iu },
  { request: /排序|最高|最低|对照|差异|比较|变化|rank|highest|lowest|compare|difference|trend/iu,
    support: /\b(?:higher|lower|highest|lowest|largest|smallest|compared|increased?|decreased?|respectively|outperform\w*|whereas)\b|[<>]/iu },
];
const canonical = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('_', ' ');
const previousWork = /\bet al\.|\b(?:previous (?:reports?|studies)|previously reported|reported by)\b/iu;
function queryWeights(corpus: KnowledgeCorpus, value: string, excluded?: Set<string>) {
  const counts = new Map<string, number>();
  const conceptCounts = knowledgeConceptCounts(corpus);
  for (const term of new Set([...knowledgeTerms(value), ...knowledgeConcepts(value)])) {
    if (excluded?.has(term)) continue;
    const count = Math.max(corpus.df.get(term) ?? 0,conceptCounts.get(term) ?? 0);
    if (count) counts.set(term,count);
  }
  const weights = [...counts].map(([term, count]) => [term, Math.min(6, Math.log1p(corpus.documents.length / count))] as const);
  const total = weights.reduce((sum, [,w]) => sum + w, 0) || 1;
  return (words: Set<string>) => weights.reduce((sum, [term,w]) => sum + (words.has(term) ? w : 0), 0) / total;
}

const localWords = new WeakMap<Document, Set<string>>();
const metals = new Set(['nickel','cobalt','zinc','iron','manganese','copper','chromium','magnesium','lithium','aluminium','titanium']);
function anchorWords(doc: Document) {
  const cached = localWords.get(doc);
  if (cached) return cached;
  const prefix = `samples.${doc.hit.sample_id}.`;
  const text = doc.hit.quotes.join(' ') + ' ' + doc.hit.fields.map(f => f.field_path.slice(prefix.length).replaceAll('.',' ') + ' ' + (f.unit ?? '')).join(' ');
  const words = new Set([...knowledgeTerms(text), ...doc.local]);
  localWords.set(doc, words);
  return words;
}

function scopedHits(corpus: KnowledgeCorpus, plan: KnowledgePlan, target: KnowledgeTarget, questionSeeds: KnowledgeHit[],
  limit: number, scope: { paper_id?: string; source_kind?: 'body' | 'si' }, separateStudies: boolean) {
  const papers = paperIndex(corpus);
  const seeds = target.subject === plan.query ? questionSeeds :
    searchKnowledge(corpus, target.subject, { mode: 'diverse', limit: 16, ...scope }).hits;
  const subjectMatch = queryWeights(corpus, target.subject);
  // Several metals in one material are a joint identity clue. For example, a
  // nickel-only sample in a paper that also studies manganese is a weak match
  // for a Ni–Mn question, however many requested temperatures it reports.
  const materialName = target.subject.replace(/泡沫镍|镍泡沫|镍网|\b(?:nickel|Ni)[ -](?:foam|mesh)\b/giu,' ');
  const isSeries = /[、,]/u.test(materialName) && /排序|各自|分别|系列|rank|series|respectively/iu.test(materialName+' '+target.evidence);
  const material = isSeries || /或|\bor\b/iu.test(materialName) ? [] : [...knowledgeConcepts(materialName)].filter(c => metals.has(c));
  const identityFactor = (features: Set<string>) => {
    if (!material.length) return 1;
    const found = material.filter(element => features.has(element)).length;
    const coverage = found / material.length;
    return 0.20 + 0.80 * coverage**3;
  };
  // Recover distinguishing clues lost when a broad question is paraphrased into a
  // short target. Terms explicitly belonging to the opposite side must not earn
  // original-question relevance on this side.
  const otherTerms = new Set(plan.targets.filter(t => t !== target).flatMap(t => [...knowledgeTerms(t.subject),...knowledgeConcepts(t.subject)]));
  for (const term of [...knowledgeTerms(target.subject),...knowledgeConcepts(target.subject)]) otherTerms.delete(term);
  const questionMatch = queryWeights(corpus, plan.query, otherTerms);
  const evidenceMatch = queryWeights(corpus, target.evidence);
  const cues = evidenceCues.filter(cue => cue.request.test(target.evidence));
  const strength = (ranked: KnowledgeHit[]) => {
    const studies = new Map<string,number>();
    for (const [rank,hit] of ranked.entries()) {
      if (!studies.has(hit.paper_id)) studies.set(hit.paper_id, 0.5/(1+rank/3) + 0.5*hit.score/Math.max(1,ranked[0].score));
    }
    return studies;
  };
  const subjectRanks = strength(seeds), questionRanks = strength(questionSeeds);
  const shortlist = [];
  for (const [id,paper] of papers) {
    if (scope.paper_id && id !== scope.paper_id) continue;
    if (scope.source_kind && !paper.docs.some(d => d.hit.source_kind === scope.source_kind)) continue;
    const identities = [paper.heading,...paper.samples];
    const identity = Math.max(...identities.map(subjectMatch));
    // Metadata also admits studies that were crowded out of the passage shortlist.
    // Keep a strong subject signal; original-query hits alone may belong to the other target.
    const coverage = subjectMatch(paper.indexedFeatures);
    if (!subjectRanks.has(id) && !questionRanks.has(id) && !identity) continue;
    const prior = Math.max(...identities.map(identityFactor)) * (0.18 * (subjectRanks.get(id) ?? 0) +
      0.26 * (questionRanks.get(id) ?? 0) + 0.22 * identity + 0.20 * coverage +
      0.14 * questionMatch(paper.heading));
    shortlist.push({paper,prior,identity});
  }
  const candidates = [];
  for (const {paper,prior,identity} of shortlist.sort((a,b) => b.prior-a.prior).slice(0, 6)) {
    for (const doc of paper.docs) {
      const hit = doc.hit;
      if (doc.bibliography || (scope.source_kind && hit.source_kind !== scope.source_kind)) continue;
      const words = anchorWords(doc);
      const local = evidenceMatch(words);
      const text = hit.quotes.join(' ').normalize('NFKC');
      const quantities = cues.filter(cue => cue.support.test(text)).length / Math.max(1, cues.length);
      const sampleWords = doc.sampleIdentity;
      const topical = Math.max(subjectMatch(words), sampleWords ? subjectMatch(sampleWords) : 0);
      if (!local && !quantities && !topical) continue;
      const citedContext = hit.part === 'pdf_passage' && previousWork.test(text);
      const conditions = hit.fields.filter(f => f.status === 'reported' && f.field_path.includes('.conditions.'));
      const boundCoverage = cues.filter(cue => conditions.some(f => cue.support.test(String(f.raw ?? f.value ?? '')))).length / Math.max(1,cues.length);
      const score = (sampleWords ? identityFactor(sampleWords) : 1) * (0.18 + 0.82 * prior) * (0.22 + 0.78 * Math.max(topical,identity/2)) *
        (0.14 + 0.40 * local + 0.24 * quantities + 0.22 * questionMatch(words)) *
        (1 + boundCoverage) * (citedContext ? 0.75 : 1);
      candidates.push({ hit, score });
    }
  }
  candidates.sort((a,b) => b.score - a.score);
  // Repeated extraction of one paragraph for many samples must not consume an entire target's budget.
  const selected: KnowledgeHit[] = [];
  const seen = new Set<string>(), perPage = new Map<string, number>();
  for (const { hit, score } of candidates) {
    const page = JSON.stringify([hit.doi || hit.paper_id, hit.source_path, hit.page]);
    const key = JSON.stringify([page, hit.quotes]);
    // Independent, sample-bound operations can share a physical page (e.g.
    // drying, calcination and activation). Preserve them; cap repetitive PDF windows.
    if (seen.has(key) || (hit.part === 'pdf_passage' && (perPage.get(page) ?? 0) >= 2)) continue;
    seen.add(key);
    if (hit.part === 'pdf_passage') perPage.set(page, (perPage.get(page) ?? 0) + 1);
    selected.push({ ...hit, score });
    if (selected.length >= limit) break;
  }
  if (separateStudies && selected.length) {
    const studies = new Set(selected.map(knowledgeStudyKey));
    for (const { hit, score } of candidates) {
      if (score < 0.8 * selected[0].score) break;
      const id = knowledgeStudyKey(hit);
      if (!studies.has(id)) { selected.push({...hit,score}); studies.add(id); }
    }
  }
  return selected;
}

export function searchKnowledgePlan(corpus: KnowledgeCorpus, plan: KnowledgePlan,
    options: { strategy?: Strategy; limit?: number; paper_id?: string; source_kind?: 'body' | 'si' } = {}) {
  const { strategy = 'scoped', limit = 8, paper_id, source_kind } = options;
  if (!plan?.query?.trim() || plan.query.length > 2000 || !Array.isArray(plan.targets) ||
      !plan.targets.length || plan.targets.length > 4) throw new Error('需要原问题及 1–4 个检索目标');
  for (const target of plan.targets) {
    if (!target?.subject?.trim() || !target.evidence?.trim() || target.subject.length + target.evidence.length > 1950) {
      throw new Error('每个目标需要材料/路线 subject 及所需证据 evidence，两项总长限 1950 字符');
    }
  }
  if (!['flat','scoped'].includes(strategy) || !Number.isInteger(limit) || limit < plan.targets.length || limit > 24) {
    throw new Error('strategy 须为 flat 或 scoped；limit 须至少覆盖每个目标，且不超过 24');
  }
  const questionSeeds = strategy === 'scoped' ? searchKnowledge(corpus,plan.query,{mode:'diverse',limit:16,paper_id,source_kind}).hits : [];
  const separateStudies = !paper_id &&
    /(?:两篇|两项研究|不同(?:的)?(?:论文|研究)|独立研究|跨(?:论文|文献)|各(?:找|举)一篇|\b(?:two|independent|different|separate) (?:studies|papers)\b)/iu.test(plan.query);
  const lists = plan.targets.map(target => strategy === 'flat'
    ? searchKnowledge(corpus, target.subject + ' ' + target.evidence, { mode: 'diverse', limit, paper_id, source_kind }).hits
    : scopedHits(corpus, plan, target, questionSeeds, limit, { paper_id, source_kind }, separateStudies));
  if (strategy === 'scoped' && separateStudies) {
    if (lists.length===1) {
      const list = lists[0], first = list[0];
      const alternative = first ? list.findIndex(hit=>knowledgeStudyKey(hit)!==knowledgeStudyKey(first) && hit.score>=0.8*first.score) : -1;
      if (alternative>1) list.splice(1,0,...list.splice(alternative,1));
    } else {
      const leads = chooseDistinctStudyLeads(lists);
      for (const [i,list] of lists.entries()) if (leads[i]>0) list.unshift(...list.splice(leads[i],1));
    }
  }
  const hits: PlanHit[] = [], seen = new Map<string,PlanHit>();
  // Round robin preserves each side's chance to contribute before filling the remaining slots.
  for (let depth = 0; depth < limit && hits.length < limit; depth++) {
    for (const [i, list] of lists.entries()) {
      const h = list[depth];
      if (!h) continue;
      const key = JSON.stringify([h.paper_id,h.sample_id,h.source_path,h.page,h.part,h.quotes]);
      const prior = seen.get(key);
      if (prior) { if (!prior.target_indices.includes(i)) prior.target_indices.push(i); continue; }
      if (hits.length === limit) continue;
      const hit = { ...h, target_index: i, target_indices: [i], target: plan.targets[i].subject, evidence_need: plan.targets[i].evidence };
      hits.push(hit); seen.set(key, hit);
    }
  }
  return { query: plan.query, strategy, targets: plan.targets, warnings: corpus.warnings,
    separate_studies_requested:separateStudies, candidate_studies:new Set(hits.map(knowledgeStudyKey)).size, hits };
}

function textWindow(text: string, length: number, target: PlanHit) {
  if (text.length <= length || !length) return 0;
  const terms = new Set([...knowledgeTerms(target.evidence_need), ...knowledgeConcepts(target.evidence_need)]);
  const topic = new Set([...knowledgeTerms(target.target), ...knowledgeConcepts(target.target)]);
  const cues = evidenceCues.filter(c => c.request.test(target.evidence_need));
  const step = Math.max(1, Math.floor(length / 3));
  let best = 0, bestScore = -1;
  for (let i = 0; ; i += step) {
    const offset = Math.min(i, text.length - length);
    const snippet = text.slice(offset, offset + length);
    const words = new Set([...knowledgeTerms(snippet), ...knowledgeConcepts(snippet)]);
    const matches = (set: Set<string>) => [...set].filter(term => words.has(term)).length;
    const score = 2 * matches(terms) + 0.5 * matches(topic) +
      3 * cues.filter(c => c.support.test(snippet.normalize('NFKC'))).length;
    if (score > bestScore) { best = offset; bestScore = score; }
    if (offset + length === text.length) break;
  }
  return best;
}

/** Compact the same raw excerpts for both strategies. Field values carry their sample path and status. */
export function presentPlanEvidence(hits: readonly PlanHit[], maxChars = 6200) {
  if (!Number.isInteger(maxChars) || maxChars < 640) throw new Error('证据输出窗口至少需要 640 字符');
  const result = [];
  let remaining = maxChars - 2;
  let nextEvidenceId = 1;
  for (const [i, hit] of hits.entries()) {
    const budget = Math.floor(remaining / (hits.length - i));
    const selected = chooseQuote(hit);
    const full = hit.quotes[selected];
    const matching = coveredFields(hit,selected);
    const operation = matching.find(f => f.field_path.endsWith('.operation') && f.status === 'reported');
    const operationName = operation?.value ?? operation?.raw;
    const row = { evidence_id: 'E' + nextEvidenceId, target_index: hit.target_index, target_indices: hit.target_indices, paper_id: hit.paper_id,
      title: hit.title.slice(0, 150), sample_id: hit.sample_id || null, sample: hit.sample?.slice(0,100) || null,
      ...(typeof operationName === 'string' && operationName.length <= 100 ? {operation:operationName} : {}), source_id: hit.source_id,
      source_kind: hit.source_kind, page: hit.page, part: hit.part, version: hit.version,
      quote: '', excerpted: true, quote_offset: 0,
      page_text_offset: hit.page_text_offset, fields: [] as { field: string; value: FactValue; unit: string | null; status: string; note?:string }[] };
    const fieldRoom = Math.min(600, Math.floor(budget*0.45),
      Math.max(0,budget-JSON.stringify(row).length-Math.min(200,full.length)));
    // Within a step, keep the requested physical conditions ahead of a long
    // operation description which is already present in the excerpt.
    const needs = new Set([...knowledgeTerms(hit.evidence_need),...knowledgeConcepts(hit.evidence_need)]);
    const priority = (f: typeof matching[number]) => {
      const path = f.field_path.slice(`samples.${hit.sample_id}.`.length).replaceAll('.',' ');
      const clues = new Set([...knowledgeTerms(path), ...knowledgeConcepts(path)]);
      return [...needs].filter(t => clues.has(t)).length + Number(f.field_path.includes('.conditions.'));
    };
    const ordered = matching.map(f => ({f,priority:priority(f)})).sort((a,b) => b.priority-a.priority);
    for (const {f} of ordered) {
      const projected = { field: f.field_path, value: f.raw ?? f.value, unit: f.unit, status: f.status, ...(f.note && {note: f.note}) };
      if (JSON.stringify([...row.fields, projected]).length <= fieldRoom) row.fields.push(projected);
    }
    let available = Math.max(0, budget - JSON.stringify(row).length - 8);
    do {
      row.quote_offset = textWindow(full, available, hit);
      row.page_text_offset = hit.page_text_offset === undefined ? undefined : hit.page_text_offset + row.quote_offset;
      row.quote = full.slice(row.quote_offset, row.quote_offset + available);
      row.excerpted = row.quote.length < full.length;
      const excess = JSON.stringify(row).length - budget;
      if (excess <= 0) break;
      available = Math.max(0, available - excess);
    } while (available);
    if (!available || JSON.stringify(row).length > budget) continue;
    if (row.excerpted) {
      const visible = canonical(row.quote).replace(/\s/g, '');
      row.fields = row.fields.filter(f => {
        if (f.value == null) return false;
        const value = canonical(String(f.value)).replace(/\s/g,'');
        if (!value) return false;
        const literal = value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
        const boundary = new RegExp((/^[\d.]/.test(value) ? '(?<![\\d.])' : '') + literal + (/\d$/.test(value) ? '(?![\\d.])' : ''),'u');
        return boundary.test(visible);
      });
    }
    if (!row.quote.trim()) continue;
    result.push(row);
    nextEvidenceId++;
    remaining -= JSON.stringify(row).length + 1;
  }
  return result;
}
type FactValue = KnowledgeHit['fields'][number]['value'];

// Different field references may quote shorter spans within one and the same
// sentence about this sample/operation. Use the actual containing sentence;
// never paste independent evidence fragments together.
function coveredFields(hit: PlanHit, index: number) {
  const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/gu,' ').trim();
  const full = normalize(hit.quotes[index]);
  const covered = new Set<number>([index]);
  for (const [i,source] of hit.quotes.entries()) {
    if (i === index) continue;
    const nested = normalize(source);
    if (nested.length >= 12 && full.includes(nested)) covered.add(i);
  }
  return hit.fields.filter(f => covered.has(f.quote_index));
}

function chooseQuote(hit: PlanHit) {
  const requested = new Set([...knowledgeTerms(hit.evidence_need), ...knowledgeConcepts(hit.evidence_need)]);
  let best = 0, maximum = -1;
  for (const [index, quote] of hit.quotes.entries()) {
    const text = canonical(quote + ' ' + coveredFields(hit,index).map(f => f.field_path).join(' '));
    const words = new Set([...knowledgeTerms(text), ...knowledgeConcepts(text)]);
    const matches = [...requested].filter(term => words.has(term)).length +
      evidenceCues.filter(cue => cue.request.test(hit.evidence_need) && cue.support.test(quote.normalize('NFKC'))).length;
    if (matches > maximum || (matches === maximum && quote.length < hit.quotes[best].length)) {
      maximum = matches; best = index;
    }
  }
  return best;
}
