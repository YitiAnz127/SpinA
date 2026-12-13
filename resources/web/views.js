import { action, el, field, title } from './view-kit.js';
import { renderStudies } from './research-view.js';
import { renderWorkbench } from './workbench.js';
import { renderProviderSettings } from './provider-settings.js';
import { renderArchive } from './conversations.js';
import { progress, appearanceControls } from './motion.js';
import { bindPicker } from './picker.js';

const pageSize = 12;
const nf = new Intl.NumberFormat('zh-CN');

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return nf.format(Math.round(bytes / 1024)) + ' KB';
  return nf.format(Math.round(bytes / 1024 / 1024 * 10) / 10) + ' MB';
}

export function libraryName(source) {
  return ({ work: '项目工作库', demo: '随附文献快照', custom: '指定文献库' })[source] || '本地文献库';
}

const jobStates = { ready: '已添加', running: '正在检索', done: '检索完成', failed: '检索失败', interrupted: '已中断' };

function createJobRow(job, context, report) {
  const row = el('li', 'sv-job');
  const header = el('div', 'sv-heading-row');
  const info = el('div', 'sv-file-text');
  const name = el('strong', '', job.name);
  const meta = el('span', 'sv-meta');
  info.append(name, meta);
  const remove = action('移除', () => run('removeJob', { id: job.id }), 'sv-button sv-subtle');
  remove.title = '从附件列表移除，保留原件';
  remove.setAttribute('aria-label', '移除附件 ' + job.name);
  header.append(info, remove);
  const form = el('form', 'sv-job-form');
  const query = field('原文关键词', 'query');
  const submit = el('button', 'sv-button', '搜索 PDF');
  submit.type = 'submit';
  const log = el('details', 'sv-log');
  const output = el('pre');
  log.append(el('summary', '', '检索结果'), output);
  form.append(query, submit);
  row.append(header, form, log);
  let latest = job, pending = false;
  function update(next) {
    latest = next;
    meta.textContent = [formatBytes(next.size), next.paperId, jobStates[next.status]].filter(Boolean).join(' · ');
    const busy = pending || next.status === 'running';
    if (busy) meta.replaceChildren(progress('正在处理', 'scan'));
    remove.disabled = busy;
    form.hidden = !(next.actions ?? []).includes('search');
    for (const control of form.elements) control.disabled = busy;
    output.textContent = next.log || '';
    log.hidden = !next.log;
  }
  async function run(method, params) {
    if (pending) return;
    pending = true;
    update(latest);
    try { await context.syncJobs(method, params); }
    catch (error) { report(error.message || String(error)); }
    finally { pending = false; update(latest); }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const params = Object.fromEntries(new FormData(form));
    run('runJob', { ...params, id: latest.id, action: 'search' });
  });
  update(job);
  return { row, update };
}

function renderDesktopQueue(root, context, signal) {
  const studies = el('div');
  root.append(studies);
  renderStudies(studies, context, signal);
  const head = el('header', 'sv-heading-row');
  head.classList.add('sv-section');
  const controls = el('div', 'sv-actions');
  controls.append(action('导入与蒸馏', () => context.onTools('workflows', {command:'attachment-import'})),
    action('添加 PDF', context.onPickFiles));
  head.append(el('h2', '', '论文附件'), controls);
  const status = el('p', 'sv-caption', '正在读取论文附件…');
  status.setAttribute('role', 'status');
  const retry = action('重新读取', refresh);
  retry.hidden = true;
  const list = el('ul', 'sv-list');
  const items = new Map();
  root.append(head, status, retry, list);
  let timer;
  function report(message) {
    if (signal.aborted) return;
    status.textContent = message;
    retry.hidden = false;
  }
  function draw(jobs) {
    clearTimeout(timer);
    retry.hidden = true;
    status.textContent = jobs.length ? nf.format(jobs.length) + ' 个附件' : '添加 PDF 后可按关键词检索原文。';
    const ids = new Set(jobs.map(job => job.id));
    for (const [id, item] of items) {
      if (!ids.has(id)) { item.row.remove(); items.delete(id); }
    }
    jobs.forEach((job, index) => {
      let item = items.get(job.id);
      if (!item) {
        item = createJobRow(job, context, report);
        items.set(job.id, item);
      } else item.update(job);
      if (list.children[index] !== item.row) list.insertBefore(item.row, list.children[index] ?? null);
    });
    if (jobs.some(job => job.status === 'running')) timer = setTimeout(refresh, 1100);
  }
  async function refresh() {
    try { await context.syncJobs(); }
    catch (error) { report('无法读取附件：' + (error.message || error)); }
  }
  context.jobUpdates.addEventListener('update', event => draw(event.detail), { signal });
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  refresh();
}

function renderQueue(root, context) {
  const files = context.files ?? [];
  const header = el('header', 'sv-heading-row');
  header.append(title('处理队列'));
  const pick = () => context.onPickFiles();
  if (files.length) header.append(action('添加 PDF', pick, 'sv-button sv-primary'));
  root.append(header);

  if (!files.length) {
    const empty = el('section', 'sv-empty');
    empty.append(el('h2', '', '队列中还没有论文'),
      el('p', '', '选择 PDF，准备整理文献。文件仅暂存在当前页面。'),
      action('选择 PDF', pick, 'sv-button sv-primary'));
    root.append(empty);
    return;
  }

  root.append(el('p', 'sv-caption', '已选择 ' + files.length + ' 份 PDF，等待处理。文件仅暂存在当前页面。'));
  const list = el('ul', 'sv-list');
  files.forEach((item, index) => {
    const file = item.file ?? item;
    const row = el('li', 'sv-file');
    const copy = el('div', 'sv-file-text');
    copy.append(el('strong', '', file.name), el('span', 'sv-meta', formatBytes(file.size)));
    const remove = action('移除', () => context.onRemoveFile(item, index), 'sv-button sv-subtle');
    remove.setAttribute('aria-label', '移除 ' + file.name);
    row.append(copy, remove);
    list.append(row);
  });
  root.append(list);
}

function renderOpenAISettings(model, context, signal) {
  const desktop = context.desktop;
  const identity = el('p', 'sv-caption', '正在读取账号信息…');
  const accountActions = el('div', 'sv-actions');
  const status = el('p', 'sv-caption');
  status.setAttribute('role', 'status');
  const externalUsage = action('管理用量', async () => {
    try { await desktop.manageChatGPTUsage(); }
    catch (error) { if (!signal.aborted) status.textContent = error.message || String(error); }
  });
  const login = action('使用 ChatGPT 账号登录', () => context.signInChatGPT(Boolean(settings?.chatgpt?.signedIn)), 'sv-button sv-primary');
  const cancel = action('取消登录', context.cancelChatGPTLogin);
  const usePlan = action('改用 ChatGPT 套餐', () => update({ authMode: 'chatgpt' }), 'sv-button sv-primary');
  const disconnect = action('断开 ChatGPT 连接', () => update(null, true), 'sv-button sv-subtle');
  accountActions.append(login, cancel, usePlan, externalUsage, disconnect);
  const alternate = el('details', 'sv-study-section');
  alternate.append(el('summary', '', '使用 OpenAI API Key'));
  const form = el('form', 'sv-config');
  const modelField = field('OpenAI 模型 ID', 'model', { maxLength: 128, spellcheck: false, autocomplete: 'off' });
  const keyField = field('OpenAI API Key', 'apiKey', {
    type: 'password', autocomplete: 'new-password', required: false, spellcheck: false,
  });
  const modelInput = modelField.lastElementChild, keyInput = keyField.lastElementChild;
  const keyState = el('p', 'sv-meta');
  const buttons = el('div', 'sv-actions');
  const save = el('button', 'sv-button sv-primary', '保存并使用 API Key 计费');
  save.type = 'submit';
  const clear = action('清除已保存的密钥', () => update({ clearKey: true }));
  const retry = action('重新读取设置', read);
  retry.hidden = true;
  buttons.append(save, clear);
  form.append(modelField, keyField, keyState, buttons);
  alternate.append(form);
  model.append(identity, accountActions, status, retry, alternate);
  let pending = false, settings = null, accountRevision = 0;
  function drawAccount() {
    const account = settings?.chatgpt;
    const waiting = context.loginState.pending || account?.busy;
    const viaKey = settings?.authMode === 'apiKey';
    const plan = account?.signedIn ? [account.email || '已登录 ChatGPT',
      account.planEnabled ? '已授权套餐用量' : '套餐用量待授权'].join(' · ') : '';
    identity.textContent = !settings ? '正在读取账号信息…' : viaKey && settings.hasApiKey
      ? [settings.model, 'API Key 计费', plan].filter(Boolean).join(' · ')
      : plan || '使用 ChatGPT 套餐，或展开下方的 API Key 设置。';
    login.textContent = account?.signedIn ? '授权 ChatGPT 套餐用量' : '使用 ChatGPT 账号登录';
    login.hidden = !settings || waiting || (account?.signedIn && account.planEnabled);
    cancel.hidden = !waiting;
    cancel.disabled = context.loginState.cancelling;
    usePlan.hidden = waiting || !account?.signedIn || !account?.planEnabled || !viaKey;
    disconnect.hidden = waiting || !account?.signedIn;
    externalUsage.hidden = !account?.signedIn && settings?.remoteRevoked !== false;
    alternate.hidden = !settings;
    for (const c of [login, usePlan, disconnect, ...form.elements]) c.disabled = pending || Boolean(waiting);
  }
  function show(snapshot) {
    settings = snapshot;
    context.onSettings(snapshot);
    modelInput.value = settings.model;
    keyInput.value = '';
    keyInput.placeholder = settings.hasApiKey ? '输入新密钥可替换当前配置' : '输入 OpenAI API Key';
    keyState.textContent = settings.keySource === 'saved' ? '已保存 API Key。'
      : settings.keySource === 'environment' ? '已从环境变量读取 API Key。' : '尚未配置密钥。';
    clear.hidden = settings.keySource !== 'saved';
    drawAccount();
  }
  async function read() {
    retry.hidden = true;
    const revision = accountRevision;
    try {
      const received = await desktop.settings();
      if (signal.aborted) return;
      const snapshot = revision === accountRevision ? received : context.currentSettings() || received;
      show(snapshot);
      if (snapshot.authMode === 'apiKey') alternate.open = true;
      status.textContent = context.loginState.pending || snapshot.chatgpt?.busy ? '请在浏览器中完成 ChatGPT 登录和授权。' : '';
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = '无法读取模型设置：' + (error.message || error);
      retry.hidden = false;
    }
  }
  async function update(changes, disconnectAccount = false) {
    if (pending) return;
    pending = true;
    drawAccount();
    keyInput.value = '';
    try {
      const snapshot = disconnectAccount ? await desktop.disconnectChatGPT() : await desktop.saveSettings(changes);
      if (signal.aborted) { context.onSettings(snapshot); return; }
      show(snapshot);
      if (disconnectAccount) status.textContent = snapshot.remoteRevoked === false
        ? 'SpinA 已在本机断开连接。请在 ChatGPT 账号中确认或撤销应用授权。' : '已断开 SpinA 与 ChatGPT 的连接。';
      else status.textContent = changes.clearKey ? '已清除保存的密钥。' : '设置已保存。';
    } catch (error) {
      if (!signal.aborted) status.textContent = '保存失败：' + (error.message || error);
    } finally {
      pending = false;
      drawAccount();
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const model = modelInput.value.trim();
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(model)) {
      status.textContent = '请输入有效的模型 ID，可使用字母、数字、连字符、点、下划线和冒号。';
      modelInput.focus();
      return;
    }
    const apiKey = keyInput.value.trim();
    if (!apiKey && !settings?.hasApiKey) {
      status.textContent = '请填写 API Key 后再启用 API 计费。';
      keyInput.focus();
      return;
    }
    update({ authMode: 'apiKey', model, ...(apiKey && { apiKey }) });
  });
  context.loginUpdates.addEventListener('change', () => {
    accountRevision++;
    const snapshot = context.currentSettings();
    if (snapshot && snapshot !== settings) show(snapshot);
    else drawAccount();
    status.textContent = context.loginState.message;
  }, { signal });
  drawAccount();
  read();
}

function renderSettings(root, context, signal) {
  const heading = el('header', 'sv-heading-row');
  heading.append(title('设置'));
  if (context.desktop) heading.append(action('返回对话', context.onReturnToChat, 'sv-link'));
  root.append(heading);
  const model = el('section', 'sv-section');
  root.append(model);
  if (context.desktop) renderOpenAISettings(renderProviderSettings(model, context, signal), context, signal);
  else {
    model.append(el('h2', '', '研究模型'));
    const row = el('div', 'sv-setting');
    row.append(el('strong', '', 'Qwen9B'), el('span', 'sv-meta', '已训练 · 待接入'));
    model.append(row);
  }
  const appearance = el('section', 'sv-section');
  appearance.append(el('h2', '', '外观'));
  appearanceControls(appearance);
  root.append(appearance);
  const archive = el('section', 'sv-section');
  renderArchive(archive, context, signal);
  root.append(archive);
}

function factText(fact) {
  if (!fact) return '';
  if (fact.raw) return fact.raw;
  const value = Array.isArray(fact.value) ? fact.value.join('、') : fact.value;
  if (value != null && value !== '') return [value, fact.unit].filter(v => v != null && v !== '').join(' ');
  return fact.note || '';
}

const conditionLabels = {
  temperature: '温度', duration: '时长', atmosphere: '气氛', pressure: '压力',
  heating_rate: '升温速率', flow_rate: '流量', pH: 'pH'
};

function renderLibrary(root, context, signal) {
  let query = context.libraryQuery || context.librarySelection?.id || '';
  let offset = 0;
  let searchTimer;
  signal.addEventListener('abort', () => clearTimeout(searchTimer), { once: true });

  // Each request owns a fresh target. Responses to previous searches or selections
  // cannot replace newer results, even if the requests complete out of order.
  async function load(host, endpoint, params, show) {
    const target = el('div', 'sv-results');
    const loading = progress('正在读取', 'pulse');
    loading.setAttribute('role', 'status');
    target.append(loading);
    host.replaceChildren(target);
    let messageText = '暂时无法读取记录。';
    let retryable = true;
    try {
      let data;
      if (context.desktop) {
        data = await context.desktop.query(endpoint, params);
      } else {
        const response = await fetch(endpoint + '?' + new URLSearchParams(params), { signal });
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          retryable = ![404, 409].includes(response.status);
          throw new Error(error.error || '读取失败（HTTP ' + response.status + '）。');
        }
        data = await response.json();
      }
      if (!signal.aborted && root.contains(target)) {
        target.replaceChildren();
        show(target, data);
      }
    } catch (error) {
      if (signal.aborted || !root.contains(target)) return;
      const message = el('p', 'sv-caption', error.message || messageText);
      message.setAttribute('role', 'alert');
      target.replaceChildren(message);
      if (retryable) target.append(action('重试', () => load(host, endpoint, params, show)));
    }
  }

  function listPage(focusId) {
    const heading = title('文献库');
    const form = el('form', 'sv-search');
    form.setAttribute('role', 'search');
    const input = el('input');
    input.type = 'search';
    input.placeholder = '搜索题名、DOI 或论文编号';
    input.setAttribute('aria-label', input.placeholder);
    input.value = query;
    const submit = el('button', 'sv-button', '搜索');
    submit.type = 'submit';
    form.append(input, submit);
    const host = el('div');
    const top = el('header', 'sv-heading-row');
    top.append(heading);
    if (context.desktop) top.append(action('跨论文检索', () => context.onTools('evidence', {query: input.value.trim()})));
    root.replaceChildren(top, form, host);

    function list(focusFirst) {
      load(host, '/api/library', { q: query, offset, limit: pageSize }, (target, data) => {
        const source = context.desktop ? libraryName(data.librarySource || context.librarySource) : '演示库';
        const status = query ? '检索结果 · ' + nf.format(data.total) + ' 篇' : source + ' · ' + nf.format(data.total) + ' 篇论文';
        const caption = el('p', 'sv-caption', status);
        caption.setAttribute('role', 'status');
        target.append(caption);
        if (!data.papers.length) {
          target.append(el('p', 'sv-empty-message', '没有找到匹配的论文。可以换一个关键词或 DOI。'));
          return;
        }
        const papers = el('ul', 'sv-list');
        for (const paper of data.papers) {
          const item = el('li');
          const open = action('', () => detailPage(paper.id), 'sv-paper');
          const summary = el('span', 'sv-paper-main');
          summary.append(el('small', 'sv-meta', paper.id + ' · ' + nf.format(paper.samples) + ' 个样品'),
            el('strong', '', paper.title || paper.id));
          const chevron = el('span', 'sv-chevron', '›');
          chevron.setAttribute('aria-hidden', 'true');
          open.dataset.paper = paper.id;
          open.append(summary, chevron);
          item.append(open);
          papers.append(item);
        }
        target.append(papers);
        if (data.total > pageSize) {
          const nav = el('nav', 'sv-pagination');
          nav.setAttribute('aria-label', '文献库分页');
          const change = delta => {
            offset += delta;
            root.parentElement.scrollTop = 0;
            list(true);
          };
          const prev = action('上一页', () => change(-pageSize));
          const next = action('下一页', () => change(pageSize));
          prev.disabled = offset === 0;
          next.disabled = offset + data.papers.length >= data.total;
          nav.append(prev, el('span', 'sv-meta', (1 + offset / pageSize) + ' / ' + Math.ceil(data.total / pageSize)), next);
          target.append(nav);
        }
        const restored = Array.from(papers.querySelectorAll('button')).find(node => node.dataset.paper === focusId);
        if (restored) {
          restored.focus();
          focusId = undefined;
        } else if (focusFirst) papers.querySelector('button')?.focus();
      });
    }

    function search() {
      clearTimeout(searchTimer);
      query = input.value.trim();
      offset = 0;
      list(false);
    }
    form.addEventListener('submit', event => { event.preventDefault(); search(); });
    input.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(search, 180);
    });
    list(false);
  }

  function detailPage(id, selection = {}) {
    clearTimeout(searchTimer);
    const back = action('‹ 返回文献库', () => listPage(id), 'sv-link');
    const body = el('div');
    root.replaceChildren(back, body);
    root.parentElement.scrollTop = 0;
    const params = { id };
    if (selection.librarySource) params.librarySource = selection.librarySource;
    if (selection.version && selection.revision != null && selection.verifiedAt) {
      Object.assign(params, { version: selection.version, revision: selection.revision, verifiedAt: selection.verifiedAt });
    }
    load(body, '/api/paper', params, (content, paper) => {
      const heading = title(paper.title || paper.id);
      heading.classList.add('sv-paper-title');
      content.append(heading);
      heading.focus({ preventScroll: true });
      const version = paper.version === 'verified' ? '确认版' : '待核对版';
      content.append(el('p', 'sv-caption', paper.id + ' · ' + version + ' r' + paper.revision));
      if (selection.quote) {
        const anchor = el('section', 'wb-anchor');
        anchor.append(el('small', 'sv-meta', [selection.kind === 'si' ? '补充材料' : '正文', selection.sourceId,
          selection.page ? '第 ' + selection.page + ' 页' : '', selection.sampleId].filter(Boolean).join(' · ')),
          el('blockquote', '', selection.quote));
        content.append(anchor);
      }
      if (paper.doi) {
        const link = el('a', 'sv-link', 'DOI ' + paper.doi + ' ↗');
        link.href = 'https://doi.org/' + encodeURI(paper.doi);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        content.append(link);
      }
      if (context.desktop && context.onStartStudy) {
        const start = action('以本文开展研究', () => context.onStartStudy({
          id: paper.id, title: paper.title, librarySource: paper.librarySource || selection.librarySource,
          sourceRevision: paper.revision, sourceVersion: paper.version, verifiedAt: paper.verifiedAt,
        }));
        const toolbar = el('div', 'sv-actions sv-study-tools');
        toolbar.append(start, action('在本文查证据', () => context.onTools('evidence', {paper_id:paper.id})));
        content.append(toolbar);
      }
      if (!paper.samples.length) {
        content.append(el('p', 'sv-empty-message', selection.sampleId
          ? '该版本没有已选样品 ' + selection.sampleId + ' 的记录。'
          : '该版本没有制备样品记录。'));
        return;
      }
      const label = el('label', 'sv-sample-select', '制备样品');
      const select = el('select');
      for (const sample of paper.samples) {
        const option = el('option', '', sample.name || sample.id);
        option.value = sample.id;
        select.append(option);
      }
      label.append(select);
      const sampleHost = el('div');
      content.append(label, sampleHost);
      const selectSample = () => {
        const params = { paper: id, sample: select.value, version: paper.version, revision: paper.revision, verifiedAt: paper.verifiedAt };
        if (selection.librarySource) params.librarySource = selection.librarySource;
        const selectedField = select.value === selection.sampleId ? selection.field : undefined;
        load(sampleHost, '/api/sample', params, (area, data) => renderSample(area, data, params, selectedField));
      };
      select.addEventListener('change', selectSample);
      if (selection.sampleId) {
        select.value = selection.sampleId;
        if (select.selectedIndex < 0) {
          const placeholder = el('option', '', '选择其他样品');
          placeholder.disabled = true;
          select.prepend(placeholder);
          select.selectedIndex = 0;
          const missing = el('p', 'sv-caption', '该版本没有已选样品 ' + selection.sampleId + ' 的记录。');
          missing.setAttribute('role', 'alert');
          sampleHost.append(missing);
          bindPicker(select, '制备样品');
          return;
        }
      }
      bindPicker(select, '制备样品');
      selectSample();
    });
  }

  function renderSample(area, data, params, selectedField) {
    function factRow(list, label, fact, path) {
      const value = factText(fact);
      if (!value) return;
      const row = el('div', 'sv-fact');
      row.append(el('dt', '', label), el('dd', '', value));
      if (fact.evidence?.length) {
        const references = el('div', 'sv-references');
        references.hidden = true;
        const toggle = action('查看依据', () => {
          references.hidden = !references.hidden;
          toggle.setAttribute('aria-expanded', String(!references.hidden));
          toggle.textContent = references.hidden ? '查看依据' : '收起依据';
          if (references.hidden || references.childElementCount) return;
          load(references, '/api/evidence', { ...params, field: path }, (panel, evidence) => {
            for (const field of evidence.fields) {
              for (const ref of field.fact.evidence) {
                const source = evidence.sources.find(s => s.id === ref.source_id);
                const kind = source?.kind === 'body' ? '正文' : source?.kind === 'si' ? '补充材料' : ref.source_id;
                const quote = el('blockquote', '', ref.quote);
                quote.append(el('cite', '', kind + ' · 第 ' + ref.page + ' 页'));
                panel.append(quote);
              }
            }
          });
        }, 'sv-link sv-reference-toggle');
        toggle.setAttribute('aria-expanded', 'false');
        row.lastChild.append(toggle, references);
        if (path === selectedField) {
          toggle.click();
          requestAnimationFrame(() => { if (toggle.isConnected) toggle.scrollIntoView({ block: 'nearest' }); });
        }
      }
      list.append(row);
    }
    for (const sample of data.preparation.samples) {
      const section = el('section', 'sv-section');
      const isSelected = sample.local_id === params.sample;
      const heading = el('h2', '', (isSelected ? '样品 · ' : '共用流程 · ') + (sample.name || sample.local_id));
      const facts = el('dl', 'sv-facts');
      const prefix = 'samples.' + sample.local_id;
      factRow(facts, '方法', sample.method, prefix + '.method');
      for (const phase of sample.phases ?? []) {
        factRow(facts, phase.role === 'target_spinel' ? '目标相' : '物相', phase.formula, prefix + '.phases.' + phase.local_id + '.formula');
      }
      for (const material of sample.materials ?? []) {
        const base = prefix + '.materials.' + material.local_id;
        const name = factText(material.identity);
        factRow(facts, '原料', material.identity, base + '.identity');
        factRow(facts, name ? name + ' 用量' : '用量', material.amount, base + '.amount');
      }
      for (const [index, step] of (sample.steps ?? []).entries()) {
        const base = prefix + '.steps.' + step.local_id;
        const field = factText(step.operation) ? 'operation' : 'description';
        factRow(facts, '步骤 ' + (index + 1), step[field], base + '.' + field);
        for (const condition of step.conditions ?? []) {
          factRow(facts, conditionLabels[condition.name] ?? condition.name, condition.fact, base + '.conditions.' + condition.name);
        }
      }
      section.append(heading, facts);
      if (!facts.childElementCount) section.append(el('p', 'sv-caption', '该样品没有可展开的制备条件。'));
      area.append(section);
    }
  }
  if (context.librarySelection?.id) detailPage(context.librarySelection.id, context.librarySelection);
  else listPage();
}

export function renderView(container, view, context = {}) {
  const controller = new AbortController();
  const scroll = el('section', 'sv-scroll');
  const root = el('div', 'sv-content');
  scroll.append(root);
  container.replaceChildren(scroll);
  if (view === 'queue') {
    if (context.desktop) renderDesktopQueue(root, context, controller.signal);
    else renderQueue(root, context);
  }
  if (view === 'settings') renderSettings(root, context, controller.signal);
  if (view === 'library') renderLibrary(root, context, controller.signal);
  if (view === 'tools' && context.desktop) renderWorkbench(root, context, controller.signal);
  return () => controller.abort();
}
