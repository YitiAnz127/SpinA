import { action, el, field } from './view-kit.js';

const states = {
  satisfied: '满足路线约束', undetermined: '无法判定', violated: '不满足路线约束',
  field_match: '字段匹配', needs_review: '需核对',
  original_matched: '原件哈希一致', original_changed: '原件有变化', original_unpinned: '原件未锁定',
  original_missing: '本地缺少原件', original_unreadable: '原件无法读取',
  quote_located: '在页内定位到引文', page_unavailable: '缺少该页快照', stored_only: '仅有库内引文',
  source_changed: '快照与来源不符', quote_too_short: '引文过短', quote_not_found: '未定位到完整引文',
};
const list = value => value?.split(/[,，、;；]/).map(s => s.trim()).filter(Boolean);
const methods = [
  ['discover_knowledge_evidence','研究问题'], ['search_spinel_experiments','化学式与元素'],
  ['search_preparation_conditions','单步条件'], ['search_route_constraints','整条路线'],
];

export function rawDetails(label, data) {
  const detail = el('details', 'wb-json');
  const output = el('pre');
  detail.append(el('summary','',label), output);
  detail.addEventListener('toggle', () => {
    if (detail.open && !output.textContent) output.textContent = JSON.stringify(data, null, 2);
  });
  return detail;
}

function filters(mode, data, offset) {
  const params = {limit:8};
  if (!mode) {
    const query = data.get('query').trim();
    if (!query) throw new Error('请输入研究问题。');
    params.query = query;
    if (data.get('paper_id').trim()) params.paper_id = data.get('paper_id').trim();
    if (data.get('source_kind')) params.source_kind = data.get('source_kind');
    return params;
  }
  params.offset = offset;
  const value = key => data.get(key)?.trim();
  if (value('formula')) params.formula = value('formula');
  if (value('metals')) params.metal_elements = list(value('metals'));
  params.match = data.has('extra') ? 'superset' : 'exact';
  params.include_uncertain = !data.has('verified');
  if (mode === 1 && !params.formula && !params.metal_elements) throw new Error('请填写化学式或金属元素。');
  if (mode === 2) {
    for (const key of ['temperature','duration']) {
      const range = {};
      for (const side of ['min','max']) if (value(key+side)) range[side] = Number(value(key+side));
      if (range.min > range.max) throw new Error('下限不能高于上限。');
      if (Object.keys(range).length) params[key] = range;
    }
    if (value('terms')) params.step_terms = list(value('terms'));
    if (value('materials')) params.materials = list(value('materials')).map(term => ({terms:[term], mode:'listed'}));
    if (!params.temperature && !params.duration && !params.materials) throw new Error('请设置温度、时间或原料条件。');
  }
  if (mode === 3) {
    for (const key of ['max_temperature','max_total_duration_hours']) if (value(key)) params[key] = Number(value(key));
    for (const key of ['required_operations','forbidden_operations']) if (value(key)) params[key] = list(value(key));
    if (!['max_temperature','max_total_duration_hours','required_operations','forbidden_operations'].some(k => k in params))
      throw new Error('请至少设置一项路线约束。');
  }
  return params;
}

function resultItem(context, run, row, packetId) {
  const ref = row.record_ref;
  const id = row.paper_id || ref.paper_id;
  const section = el('article', 'wb-hit');
  const name = row.sample || row.sample_id;
  const version = ref.version === 'uncertain' ? '待核对' : '确认版';
  const marker = row.source_id ? [row.source_kind === 'si' ? 'SI' : '正文',row.source_id,'第 '+row.page+' 页'].join(' · ') : '';
  const state = states[row.overall || row.match_status] || (row.possible ? '可能匹配' : '');
  const line = el('div','wb-locator');
  line.append(el('strong','',row.evidence_id || id), el('span','sv-meta', [
    row.evidence_id && id, marker, version + ' r' + ref.revision, state, row.review_required && '待复查',
  ].filter(Boolean).join(' · ')));
  const heading = el('h3','',row.title || row.paper?.title || id);
  section.append(line, heading);
  if (name) section.append(el('p','wb-sample', name));
  const quote = row.quote || row.target_phase?.evidence?.[0]?.quote;
  if (quote) section.append(el('blockquote','',quote));
  const steps = row.step_matches || row.route?.steps;
  if (steps?.length) section.append(el('p','sv-caption', steps.slice(0,6).map(s => s.operation || s.step_id).join(' → ') +
    (steps.length > 6 ? ' …' : '')));
  const bar = el('div','sv-actions');
  const extra = el('div','wb-extra');
  const selection = {id, version:ref.version, revision:ref.revision, verifiedAt:ref.verified_at, librarySource:'work',
    sampleId:row.sample_id, sourceId:row.source_id, kind:row.source_kind, page:row.page, quote:row.quote};
  let request = 0;
  async function expand(name, args, show) {
    const n = ++request;
    extra.replaceChildren(el('p','sv-caption','正在读取…'));
    try {
      const result = await run(name, args);
      if (n !== request || !extra.isConnected) return;
      extra.replaceChildren();
      show(result);
    } catch (err) { if (n === request) extra.textContent = err.message; }
  }
  if (packetId) {
    const trace = offset => expand('trace_knowledge_evidence',
      {packet_id:packetId, evidence_ids:[row.evidence_id], offset}, data => {
        const t = data.traces[0];
        const checks = [states[t.source.original_check], states[t.page_check.status] || '本页引文未核实'];
        extra.append(el('p','wb-sample',checks.join(' · ')));
        if (t.sample_chain?.length) extra.append(el('p','sv-caption','样品继承顺序　'+t.sample_chain.map(s => s.name || s.id).join(' → ')));
        if (t.binding === 'page_passage') extra.append(el('p','sv-caption','这是页内片段，样品归属还需结合原文核对。'));
        for (const f of t.fields || t.matching_stored_fields || []) {
          const term = el('p','wb-fact');
          term.append(el('span','',f.field_path), el('strong','',f.raw || f.value || f.status));
          extra.append(term);
        }
        if (t.next_offset != null) extra.append(action('后续字段', () => trace(t.next_offset), 'sv-link'));
        extra.append(rawDetails('查看来源、字段及核对记录', t));
      });
    const page = (offset = 0) => expand('read_knowledge_page',
      {paper_id:id,source_id:row.source_id,page:row.page,offset}, data => {
        extra.append(el('p','sv-caption',data.scope), el('p','wb-page',data.text));
        const nav = el('div','sv-actions');
        if (offset) nav.append(action('上一段', () => page(Math.max(0,offset-1400)),'sv-link'));
        if (data.next_offset != null) nav.append(action('继续阅读', () => page(data.next_offset),'sv-link'));
        extra.append(nav);
      });
    bar.append(action('追溯证据', () => trace(0), 'sv-link'),action('读原页文字', () => page(), 'sv-link'),
      action('核对引文与数值', () => context.onTools('workflows', {
        command:'check-quote',paper:id,'source-id':row.source_id,page:row.page,quote:row.quote,
      }), 'sv-link'));
  }
  bar.append(action(name ? '查看样品' : '查看论文', () => context.onPaper(selection),'sv-link'));
  section.append(bar, extra);
  if (!packetId) section.append(rawDetails('展开匹配依据', row));
  return section;
}

export function renderEvidence(host, context, signal, seed = {}) {
  const run = (name,args) => context.desktop.query('/api/tools',{name,args});
  const methodsBar = el('div','wb-switch');
  methodsBar.setAttribute('aria-label','检索方式');
  const body = el('div');
  host.append(methodsBar, body);
  const buttons = methods.map(([,label],index) => action(label, () => switchMode(index),''));
  methodsBar.append(...buttons);
  let sequence = 0;
  const drafts = new Map();
  function switchMode(mode) {
    ++sequence;
    buttons.forEach((b,i) => b.setAttribute('aria-pressed',String(i === mode)));
    if (drafts.has(mode)) { body.replaceChildren(drafts.get(mode)); return; }
    const wrap = el('div');
    drafts.set(mode,wrap);
    body.replaceChildren(wrap);
    const form = el('form','wb-search');
    const inputs = el('div','wb-fields');
    const row = el('div','sv-actions');
    const host = el('div');
    const caption = el('p','sv-caption');
    caption.setAttribute('role','status');
    const start = el('button','sv-button sv-primary','检索工作库');
    start.type = 'submit';
    const add = (label,name,placeholder,opts) => inputs.append(field(label,name,{required:false,placeholder,...opts}));
    const number = (label,name,placeholder) => add(label,name,placeholder,{type:'number',step:'any',min:name.includes('duration') ? '0' : ''});
    if (!mode) {
      add('研究问题','query','如 NiCo₂O₄ 与 Co₃O₄ 的热处理条件有什么差异？',{required:true,maxLength:2000,value:seed.query || ''});
      inputs.firstChild.classList.add('wb-wide');
      add('限定论文（选填）','paper_id','如 SPINA-0202',{value:seed.paper_id || ''});
      const label = el('label','sv-field','证据范围');
      const source = el('select');
      source.name = 'source_kind';
      source.append(new Option('正文与补充材料',''),new Option('仅正文','body'),new Option('仅补充材料','si'));
      label.append(source);
      inputs.append(label);
    } else {
      add('目标相化学式','formula','NiCo2O4');
      add('金属元素','metals','Ni, Co');
      if (mode === 2) {
        number('温度下限（°C）','temperaturemin','不限');
        number('温度上限（°C）','temperaturemax','不限');
        number('时长下限（小时）','durationmin','不限');
        number('时长上限（小时）','durationmax','不限');
        add('同一步骤的原料','materials','逗号分隔，要求全部列出');
        add('步骤关键词','terms','如 煅烧, 退火');
      }
      if (mode === 3) {
        number('全程最高温度上限（°C）','max_temperature','不限');
        number('总时长上限（小时）','max_total_duration_hours','不限');
        add('必需操作','required_operations','水热, 煅烧');
        add('排除操作','forbidden_operations','如 研磨');
      }
      for (const [name, text] of [['verified','仅确认版'],['extra','允许额外金属']]) {
        const label = el('label','wb-check');
        const input = el('input');
        input.name = name;
        input.type = 'checkbox';
        label.append(input, text);
        row.append(label);
      }
    }
    row.prepend(start);
    form.append(inputs,row);
    wrap.append(form,caption,host);
    async function search(values, offset = 0) {
      const own = ++sequence;
      start.disabled = true;
      host.replaceChildren();
      caption.textContent = '正在检索工作库，首次检索需要加载本地索引…';
      try {
        const args = filters(mode,values,offset);
        const result = await run(methods[mode][0],args);
        if (signal.aborted || own !== sequence) return;
        const rows = result.hits || result.results;
        const summary = !mode ? [new Set(rows.map(r => r.paper_id)).size+' 篇论文', rows.length+' 条候选证据']
          : mode === 3 ? ['满足 '+result.satisfied, '无法判定 '+result.undetermined, '不满足 '+result.violated]
          : mode === 2 ? ['字段匹配 '+result.field_matches, '待核对 '+result.needs_review, '缺可比字段 '+result.unevaluable_samples]
          : [result.total+' 条样品与物相记录'];
        caption.textContent = summary.join(' · ');
        if (!mode && rows.length) {
          const packet = rows.map(({paper_id,source_id,page,quote,sample,sample_id,evidence_id}) =>
            ({paper_id,source_id,page,quote,sample,sample_id,evidence_id}));
          host.append(action('用本次证据检查回答', () => context.onTools('workflows', {
            command:'audit-answer',question:args.query,packet:JSON.stringify(packet, null, 2),
          }),'sv-link'));
        }
        for (const text of result.warnings || []) host.append(el('p','wb-warning',text));
        if (result.semantics) host.append(el('p','sv-caption',result.semantics));
        if (!rows.length) host.append(el('p','sv-empty-message','没有匹配的记录。可减少限制，或换一个检索词。'));
        for (const hit of rows) host.append(resultItem(context,run,hit,result.packet_id));
        if (offset || result.has_more) {
          const pager = el('div','sv-pagination');
          if (offset) pager.append(action('上一页', () => search(values,Math.max(0,offset-args.limit))));
          pager.append(el('span','sv-meta',(offset+1)+'–'+(offset+rows.length)+' / '+result.total));
          if (result.has_more) pager.append(action('下一页', () => search(values,result.next_offset)));
          host.append(pager);
        }
        if (result.target_coverage) host.append(rawDetails('按检索对象查看证据覆盖', result.target_coverage));
        if (offset) caption.scrollIntoView({block:'start'});
      } catch (error) {
        if (own === sequence) caption.textContent = error.message;
      } finally {
        start.disabled = false;
        if (own !== sequence && !host.hasChildNodes()) caption.textContent = '';
      }
    }
    form.onsubmit = event => { event.preventDefault(); search(new FormData(form)); };
  }
  switchMode(0);
}
