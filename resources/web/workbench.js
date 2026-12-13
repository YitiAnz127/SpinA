import { el, action, title, glyph } from './view-kit.js';
import { renderEvidence } from './evidence-view.js';

const jobNames = {running:'执行中',done:'已完成',cancelled:'已停止',failed:'执行失败'};
const readCommands = [
  {id:'get_distillation_result', title:'查看蒸馏记录', description:'用论文编号或任务编号查找记录。两项只填一项。',
    fields:[{name:'paper_id', label:'论文编号', placeholder:'SPINA-0202'}, {name:'run_id',label:'任务编号'},
      {name:'version',label:'记录版本',type:'select',options:[{value:'',label:'自动选择'},{value:'verified',label:'确认版'},{value:'uncertain',label:'待核对版'}]}]},
  {id:'inspect_paper_sources', title:'检查 PDF 来源', description:'读取项目原件，核对正文、补充材料、表格及 OCR 情况。',
    fields:[{name:'paper_id',label:'论文编号',placeholder:'SPINA-0202',required:true}]},
  {id:'read_paper_pages',title:'提取 PDF 文字与表格',description:'从项目原件读取物理页，每次最多 20 页。默认从首页开始读取 5 页。',
    fields:[{name:'paper_id',label:'论文编号',placeholder:'SPINA-0202',required:true},{name:'source_id',label:'来源编号',value:'src_1'},
      {name:'first_page',label:'起始页',type:'number',value:'1'},{name:'last_page',label:'截止页',type:'number'}]},
].map(c => ({...c,group:'原件与记录',local:true}));

function control(field, preset) {
  const check = field.type === 'checkbox';
  const label = el('label',check ? 'wb-check' : 'sv-field');
  let input;
  if (field.type === 'select') {
    input = el('select');
    for (const opt of field.options) input.append(new Option(opt.label,opt.value));
  } else if (field.type === 'textarea') {
    input = el('textarea');
    label.classList.add('wb-wide');
    input.rows = 4;
  } else {
    input = el('input');
    input.type = field.type || 'text';
    if (field.type === 'number') { input.min = '0'; input.step = '1'; }
  }
  input.name = field.name;
  input.required = !!field.required;
  const value = preset ?? field.value;
  if (value != null) input.value = value;
  if (field.placeholder) input.placeholder = field.placeholder;
  if (check) label.append(input, field.label);
  else label.append(el('span','',field.label + (field.required ? ' *' : '')), input);
  return label;
}

function confirmation(text) {
  const label = el('label','wb-check wb-consent');
  const input = el('input');
  input.type = 'checkbox';
  input.required = true;
  label.append(input, el('span','',text));
  return {label,input};
}

function outputBox() {
  const wrap = el('section','wb-output');
  const header = el('div','sv-heading-row');
  const state = el('strong','');
  state.setAttribute('role','status');
  const content = el('pre');
  content.tabIndex = 0;
  const copy = action('复制结果', async () => {
    try { await navigator.clipboard.writeText(content.textContent); copy.textContent = '已复制'; }
    catch { window.getSelection().selectAllChildren(content); copy.textContent = '请按 Ctrl+C'; }
    setTimeout(() => { copy.textContent = '复制结果'; }, 2000);
  }, 'sv-link');
  header.append(state,copy);
  wrap.append(header,content);
  wrap.hidden = true;
  function show(label,text = '') {
    wrap.hidden = false;
    state.textContent = label;
    if (content.textContent !== text) {
      const atEnd = content.scrollTop + content.clientHeight >= content.scrollHeight - 20;
      content.classList.toggle('wb-tabular', /(?:^|\n)─{2,}  ─{2,}/.test(text));
      content.textContent = text;
      if (atEnd && label === '执行中') content.scrollTop = content.scrollHeight;
    }
    copy.hidden = content.hidden = !text;
  }
  return {wrap,show,header,content};
}

async function renderWorkflows(host, context, signal, seed = {}) {
  const call = input => context.desktop.query('/api/workflows',input);
  const [catalog, history] = await Promise.all([call({action:'catalog'}),call({action:'list'})]);
  if (signal.aborted) return;
  const commands = [...catalog.commands,...readCommands];
  const groups = [...new Set(commands.map(c => c.group))];
  const jobs = history.jobs;
  const byId = id => commands.find(c => c.id === id);
  const selector = el('div','wb-selectors');
  const category = el('select');
  for (const g of groups) category.append(new Option(g,g));
  const choice = el('select');
  for (const [name,select] of [['工具分组',category],['选择操作',choice]]) {
    const label = el('label','sv-field',name);
    label.append(select);
    selector.append(label);
  }
  const editor = el('section','wb-editor');
  const previous = el('div','wb-records');
  const result = outputBox();
  const stop = action('停止任务', () => requestJob('cancel',activeId), 'sv-link');
  result.header.insertBefore(stop,result.header.lastChild);
  stop.hidden = true;
  host.replaceChildren(selector,editor,result.wrap,previous);
  let timer, activeId, revision = 0, lock = false;
  signal.addEventListener('abort', () => clearTimeout(timer),{once:true});
  function busy(value) {
    lock = value;
    category.disabled = choice.disabled = value;
    for (const input of editor.querySelectorAll('button,input,select,textarea')) input.disabled = value;
    for (const b of previous.querySelectorAll('button')) b.disabled = value;
  }
  function recent() {
    previous.replaceChildren();
    if (!jobs.length) return;
    previous.append(el('h3','','本窗口的运行记录'));
    for (const item of jobs) {
      const btn = action('',() => {
        showCommand(item.command);
        requestJob('status',item.id);
      },'wb-record');
      btn.append(el('span','',byId(item.command)?.title || item.command),
        el('small','sv-meta',new Date(item.startedAt).toLocaleTimeString('zh-CN')+' · '+jobNames[item.status]));
      btn.disabled = lock;
      previous.append(btn);
    }
  }
  function display(item) {
    activeId = item.id;
    const index = jobs.findIndex(j => j.id === item.id);
    const {output,...summary} = item;
    if (index < 0) jobs.unshift(summary);
    else jobs[index] = summary;
    jobs.splice(20);
    recent();
    const running = item.status === 'running';
    busy(running);
    stop.hidden = !running;
    stop.disabled = false;
    result.show(jobNames[item.status], output);
    if (running && !signal.aborted) timer = setTimeout(() => requestJob('status',item.id),900);
  }
  function error(err) {
    busy(false);
    stop.hidden = true;
    result.show('无法执行',err.message || String(err));
  }
  async function requestJob(action,id) {
    clearTimeout(timer);
    const own = ++revision;
    busy(true);
    stop.disabled = true;
    try {
      const data = await call({action,id});
      if (own === revision && !signal.aborted) display(data);
    } catch (err) { if (own === revision) error(err); }
  }
  function showCommand(id, initial = {}) {
    const spec = byId(id) || commands[0];
    category.value = spec.group;
    choice.replaceChildren(...commands.filter(c => c.group === spec.group).map(c => new Option(c.title,c.id)));
    choice.value = spec.id;
    const form = el('form','wb-form');
    const grid = el('div','wb-fields');
    for (const f of spec.fields) grid.append(control(f,initial[f.name]));
    form.append(el('p','sv-caption',spec.description),grid);
    if (spec.fields.some(f => f.required)) form.append(el('small','sv-meta','* 为必填项'));
    const approval = spec.confirm ? confirmation('我确认本次操作。'+spec.confirm.replace(/是否继续？$/,'')) : null;
    if (approval) {
      form.append(approval.label);
      grid.addEventListener('input', () => { approval.input.checked = false; });
    }
    const submit = el('button','sv-button sv-primary',spec.title);
    submit.type = 'submit';
    form.append(submit);
    editor.replaceChildren(form);
    result.wrap.hidden = true;
    form.onsubmit = async event => {
      event.preventDefault();
      if (lock) return;
      const values = Object.fromEntries(new FormData(form));
      for (const f of spec.fields) if (f.type === 'checkbox') values[f.name] = form.elements.namedItem(f.name).checked;
      const confirmed = !!approval?.input.checked;
      if (approval) approval.input.checked = false;
      busy(true);
      stop.hidden = true;
      result.show('正在启动…');
      try {
        if (spec.local) {
          const args = {};
          for (const f of spec.fields) if (values[f.name]?.trim()) args[f.name] = f.type === 'number' ? Number(values[f.name]) : values[f.name].trim();
          const data = await context.desktop.query('/api/tools',{name:spec.id,args});
          result.show('已完成', data == null ? '没有匹配记录。' : JSON.stringify(data,null,2));
          busy(false);
        } else {
          const started = await call({action:'start',command:spec.id,values,confirmed});
          if (!signal.aborted) display(started);
        }
      } catch (err) { error(err); }
    };
  }
  category.onchange = () => showCommand(commands.find(c => c.group === category.value).id);
  choice.onchange = () => showCommand(choice.value);
  const running = jobs.find(job => job.status === 'running');
  showCommand(running?.command || seed.command || 'literature-search',seed);
  recent();
  if (running) await requestJob('status',running.id);
}

function renderPi(host,context,signal) {
  const names = {closed:'未启动', starting:'正在启动', idle:'就绪', running:'执行中', stopping:'正在停止', closing:'正在关闭', error:'会话异常'};
  const status = el('p','sv-caption','正在读取会话…');
  const intro = el('p','sv-caption','使用原项目的 Pi 模型配置与独立授权。会话只在本窗口保留，关闭会话会清空对话。');
  const form = el('form','wb-form');
  const input = el('textarea');
  input.rows = 4;
  input.required = true;
  input.maxLength = 12000;
  input.placeholder = '输入研究问题或命令';
  input.setAttribute('aria-label','研究会话输入');
  const options = el('div','sv-actions');
  for (const text of ['/spina','/research','/distill','/replay status','/replay']) {
    options.append(action(text, () => { input.value = text; consent.input.checked = false; input.focus(); },'sv-link'));
  }
  const consent = confirmation('确认使用原项目配置。提问可能向模型发送匹配的论文资料、消耗额度，并按操作写入项目。');
  const start = action('启动原版 Pi', () => { if (consent.input.reportValidity()) request('start'); },'sv-button sv-primary');
  const replay = el('select');
  replay.append(new Option('沿用项目设置',''));
  const binding = el('label','sv-field','关联逐轮回放（选填）');
  binding.append(replay);
  binding.hidden = true;
  replay.onchange = () => { consent.input.checked = false; };
  context.desktop.query('/api/pi',{action:'replays'}).then(({runs}) => {
    for (const id of runs) replay.append(new Option(id,id));
    binding.hidden = !runs.length || start.hidden;
  }).catch(() => { binding.hidden = true; });
  const submit = el('button','sv-button sv-primary','发送');
  submit.type = 'submit';
  const stop = action('停止', () => request('stop'));
  const close = action('关闭会话', () => request('close'));
  const controls = el('div','sv-actions');
  controls.append(start,submit,stop,close);
  const log = outputBox();
  form.append(binding,options,input,consent.label,controls);
  host.replaceChildren(intro,status,log.wrap,form);
  let timer,revision = 0, locked = false;
  signal.addEventListener('abort', () => clearTimeout(timer),{once:true});
  input.addEventListener('input', () => { consent.input.checked = false; });
  const paint = ({state,model,output,error}) => {
    status.textContent = [model,names[state],error].filter(Boolean).join(' · ');
    start.hidden = state !== 'closed';
    binding.hidden = start.hidden || replay.options.length < 2;
    close.hidden = state === 'closed';
    close.disabled = state === 'closing';
    stop.hidden = !['running','starting'].includes(state);
    submit.hidden = input.hidden = options.hidden = state !== 'idle';
    input.disabled = input.hidden;
    consent.label.hidden = start.hidden && submit.hidden;
    if (output) {
      const tail = log.content.scrollHeight - log.content.scrollTop - log.content.clientHeight < 30;
      log.show('会话记录',output);
      if (tail) log.content.scrollTop = log.content.scrollHeight;
    } else log.wrap.hidden = true;
    if (['starting','running','stopping','closing'].includes(state)) timer = setTimeout(() => request('status'),700);
  };
  async function request(action) {
    if (locked) return;
    clearTimeout(timer);
    const own = ++revision;
    const args = {action};
    if (action === 'start' && replay.value) args.replay = replay.value;
    if (action === 'prompt') args.message = input.value;
    if (action === 'prompt' || action === 'start') {
      args.confirmed = consent.input.checked;
      consent.input.checked = false;
    }
    locked = action !== 'status';
    try {
      const snapshot = await context.desktop.query('/api/pi',args);
      if (own !== revision || signal.aborted) return;
      if (action === 'prompt') input.value = '';
      paint(snapshot);
    } catch (err) {
      if (own === revision) status.textContent = err.message;
    } finally { if (own === revision) locked = false; }
  }
  form.onsubmit = event => { event.preventDefault(); request('prompt'); };
  controls.querySelectorAll('button').forEach(b => { b.hidden = true; });
  input.hidden = consent.label.hidden = options.hidden = true;
  request('status');
}

export function renderWorkbench(root,context,signal) {
  const header = el('header','sv-heading-row');
  const summary = el('span','sv-meta','项目工作库');
  header.append(title('科研工具'),summary);
  const tabs = el('nav','wb-tabs');
  tabs.setAttribute('aria-label','科研工具分区');
  const body = el('div','wb-body');
  root.append(header,tabs,body);
  context.desktop.query('/api/summary').then(data => {
    summary.textContent = data.papers+' 篇论文 · '+data.samples.toLocaleString('zh-CN')+' 个样品';
  }).catch(err => { summary.textContent = err.message; });
  const sections = [
    ['evidence','search','证据检索',renderEvidence],
    ['workflows','sliders','项目操作',renderWorkflows],
    ['pi','activity','原版 Pi 会话',renderPi],
  ];
  let active;
  signal.addEventListener('abort', () => active?.abort(),{once:true});
  async function select(section,seed = {}) {
    active?.abort();
    const next = active = new AbortController();
    for (const b of tabs.children) b.setAttribute('aria-pressed',String(b.dataset.section === section));
    const host = el('section');
    body.replaceChildren(host);
    const render = sections.find(s => s[0] === section)[3];
    try { await render(host,context,next.signal,seed); }
    catch (err) { host.replaceChildren(el('p','wb-warning',err.message),action('重试', () => select(section,seed))); }
  }
  for (const [id,icon,text] of sections) {
    const button = action(text, () => select(id),'');
    button.prepend(glyph(icon));
    button.dataset.section = id;
    tabs.append(button);
  }
  select(context.toolPage?.section || 'evidence',context.toolPage?.values);
}
