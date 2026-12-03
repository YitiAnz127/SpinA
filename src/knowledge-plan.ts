import {
  knowledgeConcepts, knowledgeTerms, searchKnowledge,
  type KnowledgeCorpus, type KnowledgeHit,
} from './knowledge-discovery.ts';

export type KnowledgeTarget = { subject: string; evidence: string };
export type KnowledgePlan = { query: string; targets: KnowledgeTarget[] };
type Strategy = 'flat' | 'scoped';
type PlanHit = KnowledgeHit & { target_index: number; target_indices: number[]; target: string; evidence_need: string };
type Document = KnowledgeCorpus['documents'][number];

/** Explicit targets can also come from the model. Keep an ambiguous unsplit question intact. */
export function planKnowledgeQuestion(query: string): KnowledgePlan {
  const [head, ...rest] = query.trim().split(/[，,；;。？?\n]/u);
  const goal = rest.filter(Boolean).join('，').trim();
  const contrast = /比较|对比|分别|两种|各自|compare|versus|\bvs\b/iu.test(query);
  const subjects = head.replace(/^(?:请)?(?:比较|对比)\s*|^compare\s+/iu, '')
    .split(/与|以及|和|\s+(?:versus|vs\.?|and)\s+/iu).map(part => part.trim()).filter(Boolean);
  if (contrast && goal && subjects.length >= 2 && subjects.length <= 4) {
    return { query, targets: subjects.map(subject => ({ subject, evidence: goal })) };
  }
  return { query, targets: [{ subject: head.trim() || query.trim(), evidence: goal || query.trim() }] };
}

type Paper = { docs: Document[]; heading: Set<string> };
const indexed = new WeakMap<KnowledgeCorpus, Map<string, Paper>>();
function paperIndex(corpus: KnowledgeCorpus) {
  const existing = indexed.get(corpus);
  if (existing) return existing;
  const papers = new Map<string, Paper>();
  for (const doc of corpus.documents) {
    const hit = doc.hit;
    let paper = papers.get(hit.paper_id);
    if (!paper) {
      paper = { docs: [], heading: new Set([...knowledgeTerms(hit.title), ...knowledgeConcepts(hit.title)]) };
      papers.set(hit.paper_id, paper);
    }
    paper.docs.push(doc);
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
  { request: /电流|current/iu, support: /\d\s*(?:[mµμ]?A)(?:\b|\s*cm)/u },
  { request: /收率|产率|效率|转化率|yield|efficiency|conversion/iu, support: /\d\s*%|\bmol(?:es?)?\b/iu },
  { request: /形貌|形状|morpholog|shape/iu, support: /\b(?:cubes?|spheres?|spherical|rod[- ]shaped|nanorods?|nanosheets?|octahedr\w*|microspheres?)\b/iu },
  { request: /排序|最高|最低|对照|差异|比较|变化|rank|highest|lowest|compare|difference|trend/iu,
    support: /\b(?:higher|lower|highest|lowest|largest|smallest|compared|increased?|decreased?|respectively|outperform\w*|whereas)\b|[<>]/iu },
];
const canonical = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('_', ' ');
const previousWork = /\bet al\.|\b(?:previous (?:reports?|studies)|previously reported|reported by)\b/iu;
function queryWeights(corpus: KnowledgeCorpus, value: string) {
  const counts = new Map<string, number>();
  for (const term of new Set([...knowledgeTerms(value), ...knowledgeConcepts(value)])) {
    const count = corpus.df.get(term);
    // Some Chinese concepts are represented only by their English feature in an English PDF.
    if (count || !/\p{Script=Han}/u.test(term)) counts.set(term, count ?? Math.max(1, corpus.documents.length / 50));
  }
  const weights = [...counts].map(([term, count]) => [term, Math.min(6, Math.log1p(corpus.documents.length / count))] as const);
  const total = weights.reduce((sum, [,w]) => sum + w, 0) || 1;
  return (words: Set<string>) => weights.reduce((sum, [term,w]) => sum + (words.has(term) ? w : 0), 0) / total;
}

const localWords = new WeakMap<Document, Set<string>>();
function anchorWords(doc: Document) {
  const cached = localWords.get(doc);
  if (cached) return cached;
  const text = doc.hit.quotes.join(' ') + ' ' + doc.hit.fields.map(f => f.field_path.split('.').slice(2).join(' ') + ' ' + (f.unit ?? '')).join(' ');
  const words = new Set([...knowledgeTerms(text), ...doc.local]);
  localWords.set(doc, words);
  return words;
}

function scopedHits(corpus: KnowledgeCorpus, target: KnowledgeTarget, limit: number, scope: { paper_id?: string; source_kind?: 'body' | 'si' }) {
  const papers = paperIndex(corpus);
  const seeds = searchKnowledge(corpus, target.subject, { mode: 'diverse', limit: 16, ...scope }).hits;
  const subjectMatch = queryWeights(corpus, target.subject);
  const evidenceMatch = queryWeights(corpus, target.evidence);
  const cues = evidenceCues.filter(cue => cue.request.test(target.evidence));
  const shortlisted = new Map<string, number>();
  for (const [rank, seed] of seeds.entries()) {
    if (shortlisted.has(seed.paper_id)) continue;
    const paper = papers.get(seed.paper_id)!;
    const prior = 0.36 * seed.score / Math.max(1, seeds[0].score) + 0.32 / (1 + 0.35 * rank) + 0.32 * subjectMatch(paper.heading);
    shortlisted.set(seed.paper_id, prior);
  }
  const candidates = [];
  for (const [id, prior] of [...shortlisted].sort((a,b) => b[1] - a[1]).slice(0, 5)) {
    for (const doc of papers.get(id)!.docs) {
      const hit = doc.hit;
      if (doc.bibliography || (scope.source_kind && hit.source_kind !== scope.source_kind)) continue;
      const words = anchorWords(doc);
      const local = evidenceMatch(words);
      const text = hit.quotes.join(' ').normalize('NFKC');
      const quantities = cues.filter(cue => cue.support.test(text)).length / Math.max(1, cues.length);
      const topical = subjectMatch(words);
      if (!local && !quantities && !topical) continue;
      const citedContext = hit.part === 'pdf_passage' && previousWork.test(text);
      const score = (0.30 + 0.70 * prior) * (0.14 + 0.50 * local + 0.24 * quantities + 0.12 * topical) * (citedContext ? 0.75 : 1);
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
    if (seen.has(key) || (perPage.get(page) ?? 0) >= 2) continue;
    seen.add(key); perPage.set(page, (perPage.get(page) ?? 0) + 1);
    selected.push({ ...hit, score });
    if (selected.length >= limit) break;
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
  const lists = plan.targets.map(target => strategy === 'flat'
    ? searchKnowledge(corpus, target.subject + ' ' + target.evidence, { mode: 'diverse', limit, paper_id, source_kind }).hits
    : scopedHits(corpus, target, limit, { paper_id, source_kind }));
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
  return { query: plan.query, strategy, targets: plan.targets, warnings: corpus.warnings, hits };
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
    const matching = hit.fields.filter(field => field.quote_index === selected);
    const operation = matching.find(f => f.field_path.endsWith('.operation') && f.status === 'reported');
    const operationName = operation?.value ?? operation?.raw;
    const row = { evidence_id: 'E' + nextEvidenceId, target_index: hit.target_index, target_indices: hit.target_indices, paper_id: hit.paper_id,
      title: hit.title.slice(0, 150), sample_id: hit.sample_id || null, sample: hit.sample?.slice(0,100) || null,
      ...(typeof operationName === 'string' && operationName.length <= 100 ? {operation:operationName} : {}), source_id: hit.source_id,
      source_kind: hit.source_kind, page: hit.page, part: hit.part, version: hit.version,
      quote: '', excerpted: true, quote_offset: 0,
      page_text_offset: hit.page_text_offset, fields: [] as { field: string; value: FactValue; unit: string | null; status: string; note?:string }[] };
    const fieldRoom = Math.min(230, Math.floor(budget/3));
    for (const f of matching) {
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
      row.fields = row.fields.filter(f => f.value != null && visible.includes(canonical(String(f.value)).replace(/\s/g, '')));
    }
    if (!row.quote.trim()) continue;
    result.push(row);
    nextEvidenceId++;
    remaining -= JSON.stringify(row).length + 1;
  }
  return result;
}
type FactValue = KnowledgeHit['fields'][number]['value'];
function chooseQuote(hit: PlanHit) {
  const requested = new Set([...knowledgeTerms(hit.evidence_need), ...knowledgeConcepts(hit.evidence_need)]);
  let best = 0, maximum = -1;
  for (const [index, quote] of hit.quotes.entries()) {
    const text = canonical(quote + ' ' + hit.fields.filter(f => f.quote_index === index).map(f => f.field_path).join(' '));
    const words = new Set([...knowledgeTerms(text), ...knowledgeConcepts(text)]);
    const matches = [...requested].filter(term => words.has(term)).length +
      evidenceCues.filter(cue => cue.request.test(hit.evidence_need) && cue.support.test(quote.normalize('NFKC'))).length;
    if (matches > maximum) { maximum = matches; best = index; }
  }
  return best;
}
