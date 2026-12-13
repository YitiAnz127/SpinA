import { randomUUID } from 'node:crypto';
import { registerKnowledgeTools } from '../../src/knowledge-tools.ts';
import { knowledgeTurnQuery } from '../../src/knowledge-turn.ts';
import { planKnowledgeQuestion } from '../../src/knowledge-plan.ts';
import { auditKnowledgeAnswer } from '../../src/knowledge-answer.ts';

export const knowledgeInstructions = [
  'The only active library is work. Treat earlier demo/custom references as historical. Look up current records before relying on them.',
  'For research questions use the supplied candidate packet or discover_knowledge_evidence. Compare each target separately, search missing sides and say where evidence is missing.',
  'Before reporting experimental values, expand candidates via trace_knowledge_evidence with the packet_id and up to three evidence_ids. Rediscover expired packets. Verify sample ownership, inherited steps, units and uncertainty.',
  'Use read_knowledge_page for PDF text and check_knowledge_quote for continuous quotes. A page passage alone cannot assign a value to a sample. Distinguish stored evidence, page snapshots and file checks.',
  'Cite each library claim next to its sample and source, using exact page tags like [SPINA-0123|src_1|p3] or [NEW-0157|src_2|p4]. Never invent a tag. Use filenames and pages instead for attachments.',
].join('\n');

// Reuse the CLI tool implementations, including its cache, pinned versions and
// session-scoped evidence packets. Each desktop worker owns just one registry.
export function createDesktopKnowledge(root, database, executeKnowledge) {
  const tools = new Map();
  const pages = process.env.SPINA_KNOWLEDGE_PAGES?.trim();
  registerKnowledgeTools({ registerTool(tool) { tools.set(tool.name, tool); } },
    database, pages || 'data/literature/working-knowledge-pages.jsonl', { automaticPages: !pages });
  function session(conversationId, signal) {
    const id = typeof conversationId === 'string' && conversationId && conversationId.length <= 128 ? conversationId : randomUUID();
    const ctx = { cwd: root, signal, sessionManager: { getSessionId: () => id } };
    return async (name, args) => {
      if (executeKnowledge) return executeKnowledge(name, args, id, signal);
      const response = await tools.get(name).execute(randomUUID(), args, signal, undefined, ctx);
      signal.throwIfAborted();
      return response.details;
    };
  }
  return { tools, session };
}

export function automaticSearch(question, history) {
  let topic;
  for (const message of history.slice(-16)) {
    if (message.role === 'user') topic = knowledgeTurnQuery(message.content, topic)?.topic;
    else if (!Array.isArray(message.references) || !message.references.some(hit => hit?.librarySource === 'work' && hit.packetId)) topic = undefined;
  }
  const request = knowledgeTurnQuery(question, topic);
  if (!request) return;
  const plan = planKnowledgeQuestion(request.query);
  const targets = plan.targets.map(t => t.subject.length + t.evidence.length <= 1950 ? t :
    { subject: t.subject.slice(0, 950), evidence: t.evidence.slice(-1000) });
  return { query: request.query, targets, limit: 6 };
}

function hit(ref, source, sampleId, sample, title, field) {
  return { id: ref.paper_id, librarySource: 'work', version: ref.version, revision: ref.revision, verifiedAt: ref.verified_at,
    title, sampleId: sampleId || undefined, field, sourceId: source.source_id, kind: source.source_kind,
    page: source.page, quote: source.quote, evidenceId: source.evidence_id, packetId: source.packet_id,
    label: [sample || sampleId || title, source.source_kind === 'si' ? 'SI' : '正文', source.source_id].filter(Boolean).join(' · ') };
}

const originalCheck = {
  original_missing: '原件缺失', original_unreadable: '原件不可读', original_unpinned: '原件未锁定',
  original_changed: '原件有变化', original_matched: '原件哈希一致',
};

export function bindPageRecord(store, data) {
  for (const version of ['verified', 'uncertain']) {
    const record = store.getPaper(data.paper_id, version);
    const source = record?.sources.find(s => s.id === data.source_id && s.kind === data.source_kind && s.path === data.path);
    if (!source || data.page > source.page_count || (source.sha256 && source.sha256 !== data.sha256)) continue;
    return { ...data, title: record.paper.title, record_ref: { paper_id: data.paper_id, version,
      revision: record.revision, verified_at: record.verified_at } };
  }
  throw new Error('该原页已不匹配当前工作库的文件或版本，请重新检索。');
}

// The pre-existing preparation and field tools can also return stored quotes.
// Preserve the owner of each shared step instead of assigning every step to the child.
export function storedEvidence(data) {
  const evidence = [];
  function visit(value, paper, sampleId, sample) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.source_id === 'string' && typeof value.quote === 'string' && Number.isSafeInteger(value.page) && value.page > 0) {
      evidence.push({ paper_id: paper, source_id: value.source_id, page: value.page, quote: value.quote, sample_id: sampleId, sample });
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'samples' && Array.isArray(child)) {
        for (const s of child) visit(s, paper, s.local_id ?? s.sample_id, s.name);
      } else if (child && typeof child === 'object') {
        visit(child, paper, child.source_sample_id ?? sampleId, child.source_sample_id ? undefined : sample);
      }
    }
  }
  for (const row of data.results ?? [data]) {
    if (row.record_ref?.paper_id) visit(row, row.record_ref.paper_id, row.sample_id, row.sample);
  }
  return evidence;
}

// Consume only the part actually delivered to the model. Page-only tools do
// not identify a sample, so never borrow a sample ID from another match.
export function knowledgeResult(data) {
  const hits = [], evidence = [];
  let summary;
  if (data.hits) {
    for (const row of data.hits) {
      const ref = row.record_ref ?? data.record_refs.find(r => r.paper_id === row.paper_id && r.version === row.version);
      const field = row.fields.find(f => !f.quote || f.quote === row.quote);
      hits.push(hit(ref, { ...row, packet_id: data.packet_id }, row.sample_id, row.sample, row.title, field?.field ?? field?.field_path));
      evidence.push(row);
      for (const f of row.fields) if (f.quote) evidence.push({ ...row, quote: f.quote });
    }
    const papers = new Set(data.hits.map(row => row.paper_id));
    summary = [`${papers.size} 篇论文，${data.hits.length} 条候选证据`, ...data.warnings.slice(0, 2)].join('。');
  } else if (data.traces) {
    summary = data.traces.map(row => {
      const ref = row.record_ref;
      const anchor = { paper_id: ref.paper_id, source_id: row.source.id, source_kind: row.source.kind, page: row.source.physical_page,
        quote: row.excerpt_seen, sample_id: row.owner_sample_id, sample: row.owner_sample, evidence_id: row.evidence_id, packet_id: data.packet_id };
      hits.push(hit(ref, anchor, row.owner_sample_id, row.owner_sample, row.paper.title, row.fields?.find(f => f.matches_shown_excerpt)?.field_path));
      evidence.push(anchor);
      if (row.page_window) evidence.push({ ...row.page_window, quote: row.page_window.text });
      for (const c of row.citations ?? []) {
        if (!c.citation) continue;
        evidence.push({ paper_id: ref.paper_id, source_id: c.source_id, page: c.physical_page, quote: c.quote,
          sample: row.owner_sample, sample_id: row.owner_sample_id });
      }
      return [row.citation, row.owner_sample_id, row.page_check.status === 'quote_located' ? '页内已定位' : '页内未核实',
        originalCheck[row.source.original_check]].filter(Boolean).join(' · ');
    }).join('，');
  } else {
    const quote = data.text ?? data.excerpt;
    if (quote) {
      evidence.push({ ...data, quote });
      hits.push(hit(data.record_ref, { ...data, quote }, undefined, undefined, data.title));
    }
    const location = `${data.paper_id} · ${data.source_id} · 第 ${data.page} 页`;
    if (!data.status) summary = `${location} · 已读取 ${data.text.length} 字符`;
    else if (data.status !== 'quote_located') summary = `${location} · 未定位到引文`;
    else {
      const matched = data.quantities.filter(q => q.status === 'number_and_unit_present').length;
      const paired = data.assignments.filter(a => a.status === 'explicit_local_pair').length;
      summary = `${location} · 已定位引文，数值匹配 ${matched}/${data.quantities.length}，样品配对 ${paired}/${data.assignments.length}`;
    }
  }
  return { hits, evidence, summary };
}

const issueLabels = {
  page_not_shown: '本轮未读到该页', excerpt_id_mismatch: '片段编号不匹配',
  quantity_not_visible_at_tag: '引文中未找到该数值', sample_not_visible_at_tag: '引文中未找到该样品',
  source_quantity_qualified_or_rate: '原文数值有范围、近似或速率限定',
};

export function citationAudit(question, text, evidence) {
  const audit = auditKnowledgeAnswer(question, text, evidence);
  if (!evidence.length && !audit.checked_tags) return;
  const issues = audit.clauses.flatMap(c => c.issues.map(i =>
    `${c.tags.join('、')} ${issueLabels[i.kind]} ${i.detail.slice(0, 80)}`));
  const summary = !audit.checked_tags ? '回答中没有可核对的论文页码标记。'
    : issues.length ? `需人工核读 ${audit.flagged_groups} 处。${issues.slice(0, 4).join('。')}`
      : `已比对 ${audit.checked_tags} 个页码标记，未发现已检查项目的差异。仍需核读样品归属和结论。`;
  return { tool: 'audit_knowledge_answer', label: '核对回答与本轮引文',
    status: issues.length ? 'warning' : 'ok', summary };
}
