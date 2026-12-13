import { action, el, field, markdown, title } from './view-kit.js';
import { progress } from './motion.js';
import { bindPicker } from './picker.js';

const studyStates = {
  ready: '待开始', running: '进行中', review_ready: '可查看结论', awaiting_evidence: '待补充证据',
  budget_reached: '已达论文上限', awaiting_measurement: '待回填实测',
};

function formWithSubmit(text, submit) {
  const form = el('form', 'sv-study-form');
  const fields = el('div', 'sv-study-fields');
  const button = el('button', 'sv-button sv-primary', text);
  button.type = 'submit';
  form.append(fields, button);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const values = {};
    for (const input of fields.querySelectorAll('[name]')) {
      if (!input.value.trim()) continue;
      values[input.name] = input.type === 'number' ? input.valueAsNumber : input.value.trim();
    }
    submit(values);
  });
  return { form, fields };
}

function disclosure(label, contents) {
  const details = el('details', 'sv-study-section');
  details.append(el('summary', '', label), contents);
  return details;
}

function measurementForm(study, item, run) {
  const plan = item?.plan;
  const prediction = plan?.prediction;
  const { form, fields } = formWithSubmit(item ? '选择原始文件并提交' : '保存测量方案', values =>
    run({ action: item ? 'measure' : 'plan', id: study.id, ...(item && { stepId: item.id }), ...values }));
  fields.append(
    field('对照样品', 'control', { value: prediction?.control || '' }),
    field('处理样品', 'treatment', { value: prediction?.treatment || '' }),
    field('测量指标', 'metric', { value: plan?.metric || study.metric }),
    field('单位', 'unit', { value: prediction?.unit || '' }),
    field('测量协议', 'protocol', { value: plan?.protocol || '' }),
    field(item ? '实际条件' : '测量条件', item ? 'actualConditions' : 'conditions', { value: plan?.conditions || '' }),
  );
  if (item) {
    fields.append(field('对照组实测值', 'controlValue', { type: 'number', step: 'any' }),
      field('处理组实测值', 'treatmentValue', { type: 'number', step: 'any' }));
  } else {
    const label = el('label', 'sv-field', '预测方向');
    const select = el('select');
    select.name = 'direction';
    for (const [value, text] of [['increase','上升'],['decrease','下降'],['within_tolerance','在容差内']]) {
      const option = el('option', '', text);
      option.value = value;
      select.append(option);
    }
    label.append(select);
    bindPicker(select, '预测方向');
    fields.append(label, field('容差', 'tolerance', { type: 'number', step: 'any', min: '0' }));
  }
  return form;
}

export function renderStudies(root, context, signal) {
  const head = el('div', 'sv-heading-row');
  const body = el('div');
  const status = el('p', 'sv-caption');
  status.setAttribute('role', 'status');
  root.append(head, status, body);
  let busy = false;
  function header(text, control) {
    head.replaceChildren(title(text));
    if (control) head.append(control);
  }
  async function run(input) {
    if (busy || signal.aborted) return;
    busy = true;
    status.replaceChildren(['list','get'].includes(input.action) ? progress('正在读取课题', 'pulse') : progress('正在处理', 'helix'));
    root.setAttribute('aria-busy', 'true');
    const controls = [...root.querySelectorAll('button,input,select')].filter(control => !control.disabled);
    controls.forEach(control => { control.disabled = true; });
    try {
      const result = await context.desktop.research(input);
      if (signal.aborted) return;
      status.textContent = '';
      if (input.action === 'export') status.textContent = result.saved ? '研究报告已导出。' : '已取消导出。';
      else if (result?.cancelled || result?.canceled || result?.saved === false) status.textContent = '已取消选择文件。';
      else if (input.action === 'list') list(result, input.offset || 0);
      else detail(result);
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = error.message || String(error);
      if (input.action === 'list') body.replaceChildren(action('重试', () => run(input)));
    } finally {
      root.removeAttribute('aria-busy');
      controls.forEach(control => { control.disabled = false; });
      busy = false;
    }
  }
  function list({ studies, nextOffset }, offset) {
    header('研究任务', action('创建研究任务', () => create(), 'sv-button sv-primary'));
    const rows = el('ul', 'sv-list');
    body.replaceChildren(rows);
    if (!studies.length) body.append(el('p', 'sv-empty-message', '还没有研究任务。可围绕一种材料或一篇论文，跟踪关心的性能指标。'));
    for (const study of studies) {
      const row = el('li');
      const open = action('', () => run({ action: 'get', id: study.id }), 'sv-paper');
      const label = el('span', 'sv-paper-main');
      label.append(el('strong', '', study.question),
        el('small', 'sv-meta', [study.formula, studyStates[study.status] || study.status].filter(Boolean).join(' · ')));
      open.append(label, el('span', 'sv-chevron', '›'));
      row.append(open);
      rows.append(row);
    }
    if (offset > 0 || nextOffset != null) {
      const nav = el('div', 'sv-pagination');
      const previous = action('上一页', () => run({ action: 'list', offset: Math.max(0, offset - 100) }));
      const next = action('下一页', () => run({ action: 'list', offset: nextOffset }));
      previous.disabled = offset === 0;
      next.disabled = nextOffset == null;
      nav.append(previous, next);
      body.append(nav);
    }
  }
  function create(seed) {
    status.textContent = '';
    header('创建研究任务', action('返回任务列表', () => run({ action: 'list' }), 'sv-link'));
    const { form, fields } = formWithSubmit('开始研究', values => {
      const scope = values.paperId && values.paperId === seed?.id ? {
        librarySource: seed.librarySource, sourceRevision: seed.sourceRevision,
        sourceVersion: seed.sourceVersion, verifiedAt: seed.verifiedAt,
      } : {};
      run({ action: 'start', ...scope, ...values });
    });
    fields.append(field('研究问题', 'question', { placeholder: '例如：热处理温度如何影响析氧过电位？' }),
      field('关注指标', 'metric', { placeholder: '例如 OER eta10' }));
    const type = el('label', 'sv-field', '起始材料或论文');
    const mode = el('select');
    for (const [key, text] of [['formula','材料化学式'],['paperId','文献库论文编号']]) {
      const opt = el('option', '', text);
      opt.value = key;
      mode.append(opt);
    }
    type.append(mode);
    const target = field('化学式', 'formula', { placeholder: '例如 NiCo2O4' });
    function scope() {
      const paper = mode.value === 'paperId';
      target.firstChild.textContent = paper ? '论文编号' : '化学式';
      const input = target.lastElementChild;
      input.name = mode.value;
      input.placeholder = paper ? '例如 SPINA-0093' : '例如 NiCo2O4';
      input.value = paper ? seed?.id || '' : '';
    }
    if (seed) mode.value = 'paperId';
    scope();
    mode.addEventListener('change', scope);
    bindPicker(mode, '起始材料或论文');
    fields.append(type, target, field('最多研究几篇论文', 'budget', { type: 'number', min: '1', max: '50', value: '3' }));
    body.replaceChildren(form);
    if (seed?.title) body.prepend(el('p', 'sv-caption', seed.title));
    form.elements.question.focus();
  }
  function detail({ study, report, source }) {
    header('研究任务', action('返回任务列表', () => run({ action: 'list' }), 'sv-link'));
    const label = el('h2', 'sv-study-title', study.question);
    const summary = el('p', 'sv-caption', [studyStates[study.status] || study.status, study.metric,
      study.formula, source, study.id].filter(Boolean).join(' · '));
    const tools = el('div', 'sv-actions');
    if (['ready','running'].includes(study.status))
      tools.append(action('继续研究', () => run({ action: 'resume', id: study.id })));
    tools.append(action('导出报告', () => run({ action: 'export', id: study.id })));
    for (const [name, command] of [['综合证据','research-synthesis'],['修订假设','research-hypothesize']]) {
      tools.append(action(name, () => context.onTools('workflows', {command, id: study.id})));
    }
    body.replaceChildren(label, summary, tools);
    if (study.stop_reason) body.append(el('p', 'sv-caption', study.stop_reason));
    if (['awaiting_evidence','budget_reached'].includes(study.status)) {
      const { form, fields } = formWithSubmit('继续研究', values => run({ action: 'resume', id: study.id, ...values }));
      const limitReached = study.status === 'budget_reached';
      fields.append(field('补充论文编号', 'paperId', { placeholder: '例如 SPINA-0093', required: !limitReached }));
      if (limitReached) fields.append(field('新的论文篇数上限', 'budget', {
        type: 'number', min: String(study.budget + 1), max: '50', value: String(Math.min(50, study.budget + 1)),
      }));
      if (!limitReached || study.budget < 50) body.append(disclosure('补充研究材料', form));
    }
    if (report) {
      const text = markdown(report);
      text.classList.add('sv-report');
      const reportView = disclosure('研究报告', text);
      reportView.open = true;
      body.append(reportView);
    }
    const pending = (study.measurements ?? []).filter(item => !item.result);
    for (const item of pending) body.append(disclosure('回填实测 · ' + item.plan.metric, measurementForm(study, item, run)));
    if (!pending.length) body.append(disclosure('登记测量方案', measurementForm(study, null, run)));
  }
  header('研究任务');
  if (context.studySeed) create(context.studySeed);
  else run({ action: 'list' });
}
