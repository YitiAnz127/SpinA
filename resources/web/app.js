import { libraryName, renderView } from './views.js';
import { glyph, markdown } from './view-kit.js';
import { attachSegmentMotion } from './segment-motion.js';
import { conversationList, updateTopic, removeConversations } from './conversations.js';
import { initMotion, progress, wave } from './motion.js';
import { createModels, createModelMenu } from './model-menu.js';

const $ = (id) => document.getElementById(id);
const modeBar = $('mode-bar');
const modeButtons = [...modeBar.querySelectorAll('button')];
const updateModeLens = attachSegmentMotion(modeBar);
const prompts = [
  ['NiCo₂O₄ 制备路线', '查找 NiCo₂O₄ 的制备路线'],
  ['i800 热处理条件', '查看 SPINA-0202 中 i800 的温度依据'],
];
const desktop = window.spinaDesktop;
const historyKey = desktop ? 'spina.desktop.research.v1' : 'spina.web.research.v1';
const jobUpdates = new EventTarget();
const historyEvents = new EventTarget();
let jobsOperation = Promise.resolve();
let nativeSettings;
const loginUpdates = new EventTarget();
const loginState = { pending: false, cancelling: false, message: '' };
function readLocal(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
let topics = readLocal(historyKey, []);
if (!Array.isArray(topics)) topics = [];
topics = topics.filter((t) => typeof t?.title === 'string' && Array.isArray(t.turns));
let topic = null,
  page = 'home',
  mode = 'chat',
  cleanup,
  libraryQuery = '',
  librarySelection = null,
  toolPage = null,
  studySeed = null;
let files = [],
  draftFiles = [],
  detail = null,
  noticeTimer,
  detailRevision = 0;
const running = new Map();
const models = desktop && createModels(desktop);
const modelMenu = desktop && createModelMenu({
  models, topic:() => topic, native:() => nativeSettings, nativeMode:() => currentMode(nativeSettings),
  isRunning:() => topic?.turns.some(t => running.has(t)), notify:notice,
  manage:() => openPage('settings'), changed:() => { if (topic) save(); renderInput(); },
});
const mobile = matchMedia('(max-width:790px)');
function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    notice('无法保存本地设置或历史记录，本次更改保留在当前窗口。');
    return false;
  }
}
function save() {
  return store(historyKey, topics);
}
function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function button(text, fn, cls) {
  const b = node('button', cls, text);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
function notice(text, undo) {
  clearTimeout(noticeTimer);
  $('toast').textContent = text;
  if (undo) $('toast').append(button('撤销', undo));
  $('toast').hidden = false;
  noticeTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, 4000);
}
function navMobile(open) {
  $('shell').classList.toggle('mobile-nav-open', open);
  $('scrim').hidden = !open;
}
function openPage(next, query = '', selection = null) {
  modelMenu?.close();
  closeAttachmentMenu();
  if (!$('toast').querySelector('button')) $('toast').hidden = true;
  page = next;
  libraryQuery = query;
  librarySelection = next === 'library' ? selection : null;
  studySeed = next === 'queue' ? selection : null;
  toolPage = next === 'tools' ? selection : null;
  navMobile(false);
  closeDetails();
  paint();
}
function clearInput() {
  $('question').value = '';
  draftFiles = [];
  renderInput();
}
function newTopic() {
  modelMenu?.reset();
  topic = null;
  $('history-filter').value = '';
  $('trace-scroll').scrollTop = 0;
  mode = 'chat';
  clearInput();
  openPage('home');
  $('question').focus();
}
function activate(t) {
  topic = t;
  $('trace-scroll').scrollTop = 0;
  mode = 'chat';
  clearInput();
  openPage('home');
  $('stage-scroll').scrollTop = $('stage-scroll').scrollHeight;
}
const renderHistory = conversationList({
  getTopics: () => topics, current: () => page === 'home' ? topic : null, activate,
  examples: desktop ? [] : prompts.map(([title, q]) => [title, () => submit(q)]),
  change: changeTopic,
});
function changeTopic(item, op, value) {
  if (!topics.includes(item) || !updateTopic(item, op, value)) return;
  const saved = save();
  const active = topic === item;
  if (op === 'archive' && active) {
    topic = null;
    mode = 'chat';
    // Keep unsent text and selected attachments, even if the answer is still running.
    if (page === 'home') {
      closeDetails();
      closeAttachmentMenu();
      paint();
    }
  }
  if (op === 'rename' && active && page === 'home') {
    $('page-title').textContent = item.title;
    if (detail && !detail.source) $('detail-body').querySelector('h3').textContent = item.title;
  }
  if (op === 'restore') $('history-filter').value = '';
  renderHistory();
  historyEvents.dispatchEvent(new Event('change'));
  if (!saved) return;
  if (op === 'archive') notice('对话已归档', () => {
    if (!topics.includes(item) || !item.archivedAt) return;
    changeTopic(item, 'restore');
    if (active && !topic && page === 'home') {
      topic = item;
      paint();
      $('stage-scroll').scrollTop = $('stage-scroll').scrollHeight;
    }
  });
  if (op === 'restore') notice(item.pinnedAt ? '已恢复到置顶对话' : '对话已恢复');
}
function eraseHistory(scope, selection) {
  const next = removeConversations(topics, scope, selection);
  if (!next) return '对话列表已变化，请重新选择。';
  // Only commit the UI and stop in-flight requests once the history write succeeds.
  try { localStorage.setItem(historyKey, JSON.stringify(next)); }
  catch { return '无法更新本地记录，对话尚未删除。请检查存储权限后重试。'; }
  topics = next;
  for (const item of selection) for (const turn of item.turns) cancelRequest(turn);
  if (topic && !topics.includes(topic)) {
    topic = null;
    mode = 'chat';
    closeDetails();
  }
  if (!topics.length) $('history-filter').value = '';
  renderThread();
  renderHistory();
  historyEvents.dispatchEvent(new Event('change'));
  notice(scope === 'all' ? '已清除全部对话' : scope === 'archive' ? '已清空归档' : '对话已彻底删除');
}
function applySettings(settings) {
  nativeSettings = settings;
  $('source-name').textContent = libraryName(settings.librarySource);
  modelMenu.refresh();
}
function currentMode(settings) {
  if (settings?.authMode === 'apiKey' && settings.hasApiKey) return 'apiKey';
  if (settings?.authMode === 'chatgpt' && settings.chatgpt?.signedIn && settings.chatgpt.planEnabled) return 'chatgpt';
  return null;
}
async function signInChatGPT(enablePlan) {
  if (loginState.pending) return;
  loginState.pending = true;
  loginState.message = '请在浏览器中完成 ChatGPT 登录和授权。';
  loginUpdates.dispatchEvent(new Event('change'));
  try {
    const settings = await desktop.signInChatGPT({ enablePlan });
    applySettings(settings);
    loginState.message = settings.chatgpt?.signedIn
      ? (settings.chatgpt.planEnabled ? '已连接 ChatGPT 套餐。' : '已登录 ChatGPT，可继续授权套餐用量。') : '登录未完成。';
  } catch (error) {
    loginState.message = error.message || String(error);
    try { applySettings(await desktop.settings()); }
    catch (refreshError) { loginState.message += ' 无法刷新账号状态：' + (refreshError.message || refreshError); }
  } finally {
    loginState.pending = false;
    loginState.cancelling = false;
    loginUpdates.dispatchEvent(new Event('change'));
    if (page !== 'settings') notice(loginState.message);
  }
}
async function cancelChatGPTLogin() {
  if ((!loginState.pending && !nativeSettings?.chatgpt?.busy) || loginState.cancelling) return;
  const startedInThisWindow = loginState.pending;
  loginState.cancelling = true;
  loginState.message = '正在取消登录…';
  loginUpdates.dispatchEvent(new Event('change'));
  try {
    await desktop.cancelChatGPTLogin();
    if (!startedInThisWindow) {
      applySettings(await desktop.settings());
      loginState.message = '已取消登录。';
      loginState.cancelling = false;
      loginUpdates.dispatchEvent(new Event('change'));
    }
  }
  catch (error) {
    loginState.cancelling = false;
    loginState.message = error.message || String(error);
    loginUpdates.dispatchEvent(new Event('change'));
  }
}
function updateFileCount() {
  $('file-count').hidden = !files.length;
  $('file-count').textContent = files.length;
}
function syncJobs(method = 'jobs', ...params) {
  const task = jobsOperation.then(async () => {
    const result = await desktop[method](...params);
    if (!Array.isArray(result)) throw new Error('桌面服务没有返回附件列表。');
    files = result;
    draftFiles = draftFiles.filter(id => files.some(f => f.id === id));
    updateFileCount();
    renderInput();
    if (!$('attachment-menu').hidden) renderAttachmentMenu();
    jobUpdates.dispatchEvent(new CustomEvent('update', { detail: files }));
    return result;
  });
  jobsOperation = task.catch(() => {});
  return task;
}
function closeAttachmentMenu() {
  $('attachment-menu').hidden = true;
  document.querySelector('.attach').setAttribute('aria-expanded', 'false');
}
function renderAttachmentMenu() {
  const menu = $('attachment-menu');
  const list = node('div', 'attachment-options');
  for (const file of files) {
    const label = node('label');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = draftFiles.includes(file.id);
    check.onchange = () => {
      draftFiles = draftFiles.filter(id => id !== file.id);
      if (check.checked) draftFiles.push(file.id);
      renderInput();
    };
    label.append(check, node('span', '', file.name));
    list.append(label);
  }
  menu.replaceChildren(node('strong', '', '选择本次提问的附件'), list, button('从电脑选择 PDF', () => {
    closeAttachmentMenu();
    importPdfs();
  }), button('完成', () => {
    closeAttachmentMenu();
    $('question').focus();
  }));
}
function chooseAttachments() {
  if (!desktop || !files.length) return importPdfs();
  const menu = $('attachment-menu');
  if (!menu.hidden) return closeAttachmentMenu();
  renderAttachmentMenu();
  menu.hidden = false;
  document.querySelector('.attach').setAttribute('aria-expanded', 'true');
  menu.querySelector('input,button')?.focus();
}
async function importPdfs(dropped) {
  if (!desktop) {
    if (dropped) addFiles(dropped);
    else $('file-input').click();
    return;
  }
  const before = new Set(files.map(f => f.id));
  const attachToComposer = page === 'home';
  const target = topic;
  try {
    const result = dropped ? await syncJobs('importDroppedPdfs', Array.from(dropped)) : await syncJobs('pickPdfs');
    if (attachToComposer && page === 'home' && topic === target) {
      for (const file of result) {
        if (!before.has(file.id) && !draftFiles.includes(file.id)) draftFiles.push(file.id);
      }
      renderInput();
    }
  } catch (error) {
    notice(error.message || String(error));
  }
}
function removeFile(item) {
  files = files.filter((f) => f.id !== item.id);
  draftFiles = draftFiles.filter((id) => id !== item.id);
  paint();
}
function addFiles(chosen) {
  let skipped = 0;
  for (const file of chosen) {
    if (!/\.pdf$/i.test(file.name)) {
      skipped++;
      continue;
    }
    let item = files.find(
      (f) => f.name === file.name && f.size === file.size && f.file.lastModified === file.lastModified,
    );
    if (!item) {
      item = { id: crypto.randomUUID(), name: file.name, size: file.size, file };
      files.push(item);
    }
    if (page === 'home' && !draftFiles.includes(item.id)) draftFiles.push(item.id);
  }
  paint();
  if (skipped) notice('目前支持 PDF 文件，其他文件已略过。');
}
function renderInput() {
  const box = $('file-chips');
  box.replaceChildren();
  for (const item of files.filter((f) => draftFiles.includes(f.id))) {
    const b = button(item.name + ' ×', () => {
      draftFiles = draftFiles.filter((id) => id !== item.id);
      renderInput();
    });
    b.setAttribute('aria-label', '从问题中移除 ' + item.name);
    box.append(b);
  }
  box.hidden = !box.childElementCount;
  $('attachment-notice').hidden = !desktop || !draftFiles.length;
  if (desktop && draftFiles.length) {
    const route = modelMenu.current();
    $('attachment-notice').textContent = route.tools
      ? '提问时会把所选 PDF 的相关文字片段发给 ' + route.destination + '。'
      : '本次仅支持文本对话，请先验证模型工具能力或移除附件。';
  }
  $('composer').querySelector('.send').disabled = !$('question').value.trim() && !draftFiles.length;
  if (draftFiles.length || $('question').value) setCompact(false);
  const input = $('question');
  input.style.height = '';
  if (input.value && input.scrollHeight > input.clientHeight) input.style.height = input.scrollHeight + 'px';
}
const composer = $('composer');
const askBar = $('ask-bar');
function setCompact(compact, animate = false) {
  if (compact && ($('question').value || draftFiles.length || (mode === 'chat' && !topic))) compact = false;
  if (compact === composer.hidden) return;
  const before = compact ? composer : askBar, after = compact ? askBar : composer;
  const rect = before.getBoundingClientRect();
  before.hidden = true;
  after.hidden = false;
  askBar.setAttribute('aria-expanded', String(!compact));
  if (!animate || !rect.width || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const end = after.getBoundingClientRect();
  if (!end.width) return;
  // Keep the bottom edge anchored while the small capsule opens up into the editor.
  const from = 'scale(' + rect.width / end.width + ',' + rect.height / end.height + ')';
  after.getAnimations().forEach(animation => animation.cancel());
  after.animate([{ transform: from, opacity: .42 }, { transform: 'scale(1)', opacity: 1 }],
    { duration: compact ? 210 : 355, easing: 'cubic-bezier(.18,.88,.26,1.06)' });
}
function focusQuestion() {
  setCompact(false, true);
  $('question').focus({ preventScroll: true });
}
askBar.onclick = focusQuestion;
$('question').addEventListener('focus', wave);
const sizeObserver = new ResizeObserver(() => {
  const viewport = mode === 'chat' ? $('stage-scroll') : $('trace-scroll');
  const bottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 4;
  $('home-layout').style.setProperty('--composer-space', $('composer-wrap').offsetHeight + 'px');
  if (bottom && topic) viewport.scrollTop = viewport.scrollHeight;
});
sizeObserver.observe($('composer-wrap'));
document.addEventListener('pointerdown', e => {
  if (page !== 'home' || composer.hidden || e.target.closest('#composer-wrap, #topic-menu, #model-menu, dialog, .history-row')) return;
  if (e.button === 0 && !$('attachment-menu').hidden) return;
  if (e.button === 0) setCompact(true, true);
});
async function api(path, params = {}, signal) {
  if (desktop) return desktop.query('/api/' + path, params);
  const r = await fetch('/api/' + path + '?' + new URLSearchParams(params), { signal });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || '本地服务暂时不可用');
  return data;
}
const simplify = (text) => text.normalize('NFKC');
async function lookup(q, attachments, signal) {
  const input = simplify(q),
    id = input.match(/SPINA-\d{4}/i)?.[0]?.toUpperCase();
  if (id) {
    const paper = await api('paper', { id }, signal);
    const sample = paper.samples.find(
      (s) =>
        input.toLowerCase().includes(s.id.toLowerCase()) ||
        (s.name && input.toLowerCase().includes(s.name.toLowerCase())),
    );
    const match =
      sample ??
      (id === 'SPINA-0202' && /\bi800\b/i.test(input)
        ? paper.samples.find((s) => s.id === 'nico2o4_i800')
        : null);
    if (match) {
      const view = await api('sample', {
        paper: id,
        sample: match.id,
        version: paper.version,
        revision: paper.revision,
        verifiedAt: paper.verifiedAt,
      }, signal);
      const steps = view.preparation.samples.find((s) => s.local_id === match.id)?.steps ?? [];
      const temperatures = steps.flatMap((s) =>
        (s.conditions ?? []).filter((c) => c.name === 'temperature' && c.fact?.raw).map((c) => c.fact),
      );
      const fact = temperatures.at(-1),
        ev = fact?.evidence?.[0];
      return {
        heading: match.name || match.id,
        text: fact ? '该样品的制备步骤记录了 ' + fact.raw + '。' : '已找到该样品的制备记录。',
        source: id,
        quote: ev?.quote,
        page: ev?.page,
        kind: view.sources?.find((s) => s.id === ev?.source_id)?.kind,
        doi: paper.doi,
        title: paper.title,
        path: '读取论文记录 → 定位样品 → 核对库存字段',
      };
    }
    return {
      heading: id,
      text: paper.title + '。当前版本含 ' + paper.samples.length + ' 个样品。',
      source: id,
      title: paper.title,
      doi: paper.doi,
      path: '按论文编号查询演示库',
    };
  }
  const formula = input.match(/(?:[A-Z][a-z]?\d*){2,}/g)?.find((s) => /\d/.test(s));
  const symbols = input.match(/(?<![A-Za-z])[A-Z][a-z]?(?![A-Za-z])/g);
  if (formula || symbols?.length) {
    const params = formula ? { formula } : { metals: [...new Set(symbols)].join(',') };
    const d = await api('search', { ...params, limit: 5 }, signal);
    return {
      heading: (formula ?? params.metals) + ' · 样品检索',
      text:
        '按' +
        (formula ? '目标相化学式' : '金属集合') +
        '匹配到 ' +
        d.total +
        ' 条记录。' +
        (d.results.length ? '下方列出前 ' + d.results.length + ' 条，可打开文献查看制备步骤。' : ''),
      hits: d.results.map((h) => ({
        id: h.paperId,
        label: h.sample || h.sampleId,
        sampleId: h.sampleId,
        version: h.version,
        revision: h.revision,
        verifiedAt: h.verifiedAt,
        possible: h.possible,
      })),
      path: '解析检索条件 → 查询本地 SQLite → 返回匹配记录',
    };
  }
  if (!q && attachments.length)
    return {
      heading: '论文已加入处理队列',
      text: '本页暂存了 ' + attachments.length + ' 份 PDF，可在处理队列查看。',
      path: '登记本地文件',
      queue: true,
    };
  const d = await api('library', { q, limit: 4 }, signal);
  return {
    heading: d.total ? '文献检索结果' : '已保存研究问题',
    text: d.total
      ? '按题名、DOI 或编号匹配到 ' + d.total + ' 篇论文。'
      : '本地文献库没有匹配这段文字。你可以输入化学式、金属元素或论文编号继续检索。自由问答将在模型接入后提供。',
    hits: d.papers.map((p) => ({ id: p.id, label: p.title })),
    path: '按题名、DOI 和编号检索本地文献库',
  };
}
async function submit(q = $('question').value.trim()) {
  if (!q && !draftFiles.length) return;
  const route = modelMenu?.current();
  if (desktop && q && (!route.ready || (route.native && loginState.pending))) {
    if (q !== $('question').value.trim()) $('question').value = q;
    openPage('settings');
    notice(loginState.pending ? '请先完成浏览器授权。' : '请先连接服务，再从输入框下方选择模型。');
    return;
  }
  if (desktop && q && draftFiles.length && !route.tools) {
    notice('此模型未通过工具测试。请切换模型或移除附件。');
    return;
  }
  if (topic?.turns.some(t => running.has(t))) {
    notice('当前回复正在生成，按 Esc 可停止。');
    return;
  }
  const attached = files.filter((f) => draftFiles.includes(f.id));
  const names = attached.map(f => f.name);
  if (!topic || page !== 'home') {
    const modelChoice = modelMenu?.choice(null);
    topic = { id: crypto.randomUUID(), title: (q || names[0]).slice(0, 45), turns: [] };
    if (desktop) topic.modelChoice = modelChoice;
    topics.unshift(topic);
  }
  const target = topic;
  if (topics[0] !== target) topics = [target, ...topics.filter((t) => t !== target)];
  const turn = { id: crypto.randomUUID(), question: q, names, time: Date.now() };
  if (desktop) {
    turn.paperIds = [...new Set(attached.filter(f => f.paperId).map(f => f.paperId))];
    turn.attachments = attached.map(({ id, name }) => ({ id, name }));
  }
  target.turns.push(turn);
  clearInput();
  if (composer.contains(document.activeElement)) document.activeElement.blur();
  mode = 'chat';
  openPage('home');
  await answerTurn(target, turn);
}
async function answerTurn(target, turn) {
  if (!topics.includes(target) || target.turns.some(t => running.has(t))) return;
  delete turn.answer;
  const request = { id: crypto.randomUUID(), controller: new AbortController(), dispatched: false };
  const { signal } = request.controller;
  running.set(turn, request);
  save();
  renderThread();
  $('stage-scroll').scrollTop = $('stage-scroll').scrollHeight;
  let answer;
  try {
    if (!desktop) answer = await lookup(turn.question, turn.names, signal);
    else if (!turn.question) {
      answer = { heading: '已添加论文附件', text: '可以询问这些 PDF 的内容，或在研究任务中搜索原文。', queue: true, path: '添加论文附件' };
    } else {
      const expectedAuthMode = currentMode(nativeSettings);
      const route = modelMenu.current(target);
      if (!route.ready || (route.native && loginState.pending)) throw new Error('请在设置中连接服务并选择可用的模型。');
      const previous = target.turns.slice(target.historyFrom || 0, target.turns.indexOf(turn));
      const history = previous.filter(t => t.question && t.answer && !t.answer.failed && !t.answer.stopped)
        .flatMap(t => [{ role: 'user', content: t.question }, {
          role: 'assistant', content: t.answer.text, references: t.answer.hits || [], librarySource: t.answer.librarySource,
        }]);
      const attachments = turn.attachments ?? [];
      if (attachments.length) {
        const known = await syncJobs();
        signal.throwIfAborted();
        const missing = attachments.filter(file => !known.some(f => f.id === file.id));
        if (missing.length) throw new Error('找不到附件 ' + missing.map(f => f.name).join('、') + '，请重新选择文件后再提问。');
      }
      request.dispatched = true;
      const message = { requestId: request.id, conversationId: target.id, question: turn.question, history, paperIds: turn.paperIds ?? [], attachments };
      request.external = !route.native;
      if (route.native) answer = await desktop.chat({...message,expectedAuthMode});
      else {
        answer = await desktop.query('/api/model-chat',{id:route.id,version:route.version,model:route.model,message});
        answer.billing = route.billing;
      }
      if (!answer || typeof answer.text !== 'string') throw new Error('模型服务没有返回可显示的回复。');
    }
  } catch (e) {
    answer = { heading: desktop ? '对话未完成' : '检索未完成', text: e.message || String(e), failed: true, path: '请求返回错误' };
  }
  // A retry may already own this same turn. Never let a late completion take it back.
  if (running.get(turn) !== request) return;
  running.delete(turn);
  turn.answer = answer;
  save();
  if (topic === target && page === 'home') {
    renderThread();
    $('stage-scroll').scrollTop = $('stage-scroll').scrollHeight;
  }
}
function cancelRequest(turn) {
  const request = running.get(turn);
  if (!request) return false;
  running.delete(turn);
  request.controller.abort();
  if (request.dispatched) (request.external ? desktop.query('/api/model-cancel',{requestId:request.id}) : desktop.cancelChat(request.id)).catch(() => {
    notice('已停止显示回答，未能确认后台请求是否中止。');
  });
  return true;
}
function stopAnswer(turn) {
  if (!topic?.turns.includes(turn) || !cancelRequest(turn)) return;
  const text = desktop ? '已停止回答' : '已停止检索';
  turn.answer = { stopped: true, text, path: text };
  save();
  const moveFocus = document.activeElement.closest('.stop-answer');
  renderThread();
  if (moveFocus) {
    const pane = mode === 'chat' ? $('thread-content') : $('trace-content');
    pane.querySelector('.retry-stopped')?.focus({ preventScroll: true });
  }
}
function pendingAnswer(turn, trace = false) {
  const row = node('div', 'answer-progress');
  const label = desktop ? '停止回答' : '停止检索';
  const stop = button(label, () => stopAnswer(turn), 'stop-answer');
  stop.prepend(glyph('stop'));
  stop.append(node('kbd', '', 'Esc'));
  stop.setAttribute('aria-keyshortcuts', 'Escape');
  stop.setAttribute('aria-label', label);
  stop.title = label + ' (Esc)';
  row.append(trace ? progress('正在处理', 'orbit') : desktop ? progress('思考中') : progress('正在检索', 'pulse'), stop);
  return row;
}
function stoppedAnswer(turn) {
  const line = node('div', 'answer-stopped');
  const state = node('span', '', turn.answer.text);
  state.setAttribute('role', 'status');
  line.append(state);
  if (topic.turns.at(-1) === turn) {
    const retry = button(desktop ? '重新回答' : '重新检索', () => answerTurn(topic, turn), 'retry-stopped');
    retry.prepend(glyph('retry'));
    line.append(retry);
  }
  return line;
}
function showResult(n, t) {
  const a = t.answer;
  const billing = a.billing || (a.authMode === 'apiKey' ? 'API Key 计费' : a.authMode === 'chatgpt' ? 'ChatGPT 套餐' : '');
  n.append(node('div', 'message-label', [a.service, a.model || (desktop ? 'SpinA' : '本地知识库'), billing].filter(Boolean).join(' · ')));
  if (a.heading) n.append(node('h3', '', a.heading));
  n.append(desktop ? markdown(a.text) : node('p', 'answer-text', a.text));
  if (a.citationWarning) n.append(node('p', 'wb-warning', a.citationWarning));
  for (const file of a.attachments ?? []) {
    const pages = file.pages?.length ? ' · 第 ' + file.pages.join('、') + ' 页' : '';
    n.append(node('p', 'message-label', file.name + pages));
  }
  for (const h of a.hits ?? []) {
    const source = h.librarySource || a.librarySource;
    const historical = desktop && source && source !== 'work';
    n.append(
      button(
        h.id +
          ' · ' +
          (h.label || h.title || h.id) +
          (h.page ? ' · 第 ' + h.page + ' 页' : '') +
          (h.version === 'uncertain' ? ' · 待核对' : '') +
          (h.possible ? ' · 可能匹配' : '') +
          (historical ? ' · ' + libraryName(source) + '历史引用' : ''),
        () => historical ? notice('该引用来自其他知识库，请在项目工作库中重新检索。') : openPage('library', h.id, h),
        'result-button',
      ),
    );
  }
  if (a.source)
    n.append(
      button(
        a.source +
          (a.page ? ' · ' + (a.kind === 'si' ? 'SI' : '正文') + '第 ' + a.page + ' 页' : ' · 论文依据'),
        () => openDetails(a),
        'result-button',
      ),
    );
  if (a.queue) n.append(button(desktop ? '查看研究任务' : '查看处理队列', () => openPage('queue'), 'result-button'));
  if (desktop && a.queue && t.attachments?.length) n.append(button('就这些附件提问', async () => {
    try {
      const known = await syncJobs();
      const wanted = t.attachments.map(f => f.id);
      const matching = known.filter(f => wanted.includes(f.id));
      draftFiles = matching.map(f => f.id);
      renderInput();
      $('question').focus();
      if (matching.length < wanted.length) notice('部分附件已移除，请重新选择缺少的文件。');
    } catch (error) { notice(error.message || String(error)); }
  }, 'result-button'));
  if (desktop && a.failed) {
    n.append(button('打开模型设置', () => openPage('settings'), 'result-button'));
    if (topic?.turns.at(-1) === t) n.append(button('重试', () => answerTurn(topic, t), 'result-button'));
  }
}
function renderThread() {
  const box = $('thread-content');
  box.replaceChildren();
  $('welcome').hidden = Boolean(topic);
  box.hidden = !topic;
  const trace = $('trace-content');
  trace.replaceChildren(node('h2', '', '研究轨迹'));
  if (!topic?.turns.length) trace.append(node('p', 'quiet', '提交问题后，这里会记录实际执行的操作。'));
  if (!topic) return;
  for (const t of topic.turns) {
    const row = node('div', 'trace-row');
    row.append(
      node('small', 'trace-time', new Date(t.time).toLocaleTimeString('zh-CN')),
      node('p', '', t.question || '添加论文'),
      node('strong', '', t.answer?.path ?? (running.has(t) ? '正在处理' : '上次请求已中断')),
    );
    for (const step of t.answer?.trace ?? []) {
      const entry = node('div', 'tool-step');
      entry.append(node('strong', '', (step.label || step.tool) + (step.status === 'error' ? ' · 失败' : '')));
      if (step.summary) entry.append(node('p', '', step.summary));
      row.append(entry);
    }
    trace.append(row);
    box.append(node('div', 'message user', [t.question, ...(t.names ?? [])].filter(Boolean).join('\n')));
    const answer = node('article', 'message');
    if (t.answer?.stopped) {
      answer.append(stoppedAnswer(t));
      row.lastElementChild.replaceWith(stoppedAnswer(t));
    } else if (t.answer) showResult(answer, t);
    else if (running.has(t)) {
      answer.append(pendingAnswer(t));
      row.lastElementChild.replaceWith(pendingAnswer(t, true));
    } else
      answer.append(
        node('p', '', '上次请求已中断，请重新提交问题。'),
      );
    box.append(answer);
  }
}
function closeDetails() {
  detail = null;
  detailRevision++;
  $('inspector').hidden = true;
  $('detail-toggle').setAttribute('aria-expanded', 'false');
  $('detail-toggle').setAttribute('aria-label', '打开课题详情');
}
function openDetails(source) {
  detail = source || {};
  const rev = ++detailRevision;
  const box = $('detail-body');
  box.replaceChildren();
  $('inspector').hidden = false;
  $('detail-toggle').setAttribute('aria-expanded', 'true');
  $('detail-toggle').setAttribute('aria-label', '关闭课题详情');
  box.append(node('h3', '', source?.source || topic?.title || '新对话'));
  if (source?.source) {
    box.append(node('p', '', source.title));
    if (source.quote)
      box.append(
        node(
          'div',
          'message-label',
          (source.kind === 'si' ? 'SI' : '正文') + '第 ' + source.page + ' 页 · 库存引文',
        ),
        node('blockquote', '', source.quote),
      );
    if (source.doi) {
      const a = node('a', '', '打开 DOI ↗');
      a.href = 'https://doi.org/' + encodeURI(source.doi);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      box.append(a);
    }
  } else {
    box.append(
      node(
        'p',
        '',
        topic ? '已记录 ' + topic.turns.length + ' 次提问。' : '可按化学式、金属集合或论文编号查询。',
      ),
    );
    const p = node('p', 'quiet', '正在读取文献库…');
    box.append(p);
    api('summary')
      .then((d) => {
        if (rev === detailRevision)
          p.textContent = (desktop ? libraryName(d.librarySource || nativeSettings?.librarySource) : '演示库') +
            '收录 ' + d.papers + ' 篇论文、' + d.samples.toLocaleString() + ' 个样品。';
      })
      .catch(error => {
        if (rev === detailRevision) p.textContent = '文献库读取失败：' + error.message;
      });
  }
}
// Both scroll panes stay mounted. Changing the segment only changes presentation.
function updateMode() {
  const chat = mode === 'chat';
  $('home-layout').classList.toggle('start', chat && !topic);
  setCompact(!(chat && !topic) && !composer.contains(document.activeElement));
  $('stage-deck').dataset.mode = mode;
  for (const [pane, active] of [
    [$('stage-scroll'), chat],
    [$('trace-scroll'), !chat],
  ]) {
    pane.inert = !active;
    pane.setAttribute('aria-hidden', String(!active));
  }
  for (const control of modeButtons) {
    control.setAttribute('aria-pressed', String(control.dataset.action === mode));
  }
  updateModeLens();
}
function setMode(next) {
  if (mode === next) return;
  mode = next;
  updateMode();
}
modeBar.addEventListener('keydown', (event) => {
  const direction = { ArrowLeft: 'chat', ArrowRight: 'trace', Home: 'chat', End: 'trace' };
  const next = direction[event.key];
  if (!next) return;
  event.preventDefault();
  setMode(next);
  modeButtons.find((button) => button.dataset.action === next)?.focus();
});
function paint() {
  cleanup?.();
  cleanup = null;
  const home = page === 'home';
  $('page-title').textContent = home ? topic?.title || '新对话' : '工作区';
  $('mode-bar').hidden = !home;
  $('detail-toggle').hidden = !home;
  $('home-layout').hidden = !home;
  $('secondary').hidden = home;
  $('shell').classList.toggle('has-content', !home || !!topic);
  document.querySelectorAll('.primary-nav button,.settings-link').forEach((b) => {
    const on = (home && !topic && b.dataset.action === 'new') || b.dataset.action === page;
    b.classList.toggle('is-active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (home) updateMode();
  if (home) modelMenu?.refresh();
  updateFileCount();
  renderHistory();
  renderInput();
  if (home) {
    $('secondary').replaceChildren();
    renderThread();
  } else
    cleanup = renderView($('secondary'), page, {
      files,
      libraryQuery,
      librarySelection,
      toolPage,
      onTools: (section, values) => openPage('tools', '', { section, values }),
      onPaper: selection => openPage('library', selection.id, selection),
      studySeed,
      topics: () => topics, historyEvents, restore: item => changeTopic(item, 'restore'), eraseHistory,
      isRunning: item => item.turns.some(t => running.has(t)),
      desktop,
      models,
      jobUpdates,
      syncJobs,
      librarySource: nativeSettings?.librarySource,
      onSettings: applySettings,
      currentSettings: () => nativeSettings,
      loginState, loginUpdates, signInChatGPT, cancelChatGPTLogin,
      onReturnToChat: () => { openPage('home'); focusQuestion(); },
      onStartStudy: paper => openPage('queue', '', paper),
      onPickFiles: () => importPdfs(),
      onRemoveFile: removeFile,
    });
}
const actions = {
  new: newTopic,
  library: () => openPage('library'),
  queue: () => openPage('queue'),
  tools: () => openPage('tools'),
  settings: () => openPage('settings'),
  attach: chooseAttachments,
  sidebar: () => {
    if (mobile.matches) navMobile(!$('shell').classList.contains('mobile-nav-open'));
    else $('shell').classList.toggle('side-closed');
  },
  inspector: () => (detail ? closeDetails() : openDetails()),
  chat: () => setMode('chat'),
  trace: () => setMode('trace'),
};
document.addEventListener('click', (e) => {
  if (!$('attachment-menu').hidden && !e.target.closest('#attachment-menu,.attach')) closeAttachmentMenu();
  const b = e.target.closest('button');
  if (!b) return;
  if (Object.hasOwn(actions, b.dataset.action)) actions[b.dataset.action]();
});
$('file-input').onchange = (e) => {
  addFiles(e.target.files);
  e.target.value = '';
};
$('scrim').onclick = () => navMobile(false);
$('composer').onsubmit = (e) => {
  e.preventDefault();
  submit();
};
$('question').oninput = renderInput;
$('question').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    submit();
  }
};
$('question').onpaste = (e) => {
  if (e.clipboardData.files.length) {
    e.preventDefault();
    importPdfs(e.clipboardData.files);
  }
};
document.addEventListener('dragover', (e) => {
  if (e.dataTransfer.types.includes('Files')) {
    e.preventDefault();
    if (page === 'home') {
      setCompact(false, true);
      $('composer').classList.add('dragging');
    }
  }
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) $('composer').classList.remove('dragging');
});
document.addEventListener('drop', (e) => {
  if (e.dataTransfer.files.length) {
    e.preventDefault();
    $('composer').classList.remove('dragging');
    importPdfs(e.dataTransfer.files);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || document.querySelector('dialog[open]') || !$('topic-menu').hidden) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ['j','n'].includes(e.key.toLowerCase())) {
    e.preventDefault();
    if (e.key.toLowerCase() === 'n') newTopic();
    else {
      if (page !== 'home') openPage('home');
      focusQuestion();
    }
    return;
  }
  if (e.key === 'Escape') {
    if (e.repeat) return;
    if (!$('attachment-menu').hidden) {
      closeAttachmentMenu();
      document.querySelector('.attach').focus();
      return;
    }
    if ($('shell').classList.contains('mobile-nav-open')) {
      navMobile(false);
      $('open-sidebar').focus();
      return;
    }
    if (detail) {
      closeDetails();
      $('detail-toggle').focus();
      return;
    }
    const turn = page === 'home' && topic?.turns.find(t => running.has(t));
    if (turn && e.target !== $('history-filter')) {
      e.preventDefault();
      stopAnswer(turn);
      return;
    }
    if (page === 'home' && composer.contains(document.activeElement)) {
      setCompact(true, true);
      if (composer.hidden) askBar.focus();
      else $('question').blur();
      return;
    }
  }
});
mobile.addEventListener('change', () => navMobile(false));
paint();
initMotion();
if (desktop) {
  $('project-tools').hidden = false;
  $('chat-account').hidden = false;
  models.request({action:'list'}).catch(err => notice('读取模型连接失败。' + err.message));
  document.querySelector('.attach').setAttribute('aria-controls', 'attachment-menu');
  $('queue-name').textContent = '研究任务';
  $('history-filter').placeholder = '搜索对话';
  $('history-filter').setAttribute('aria-label', '搜索对话');
  desktop.settings().then(async settings => {
    applySettings(settings);
    if (await desktop.consumeSignInRequest?.()) {
      openPage('settings');
      await signInChatGPT(Boolean(settings.chatgpt?.signedIn && !settings.chatgpt.planEnabled));
    }
  }).catch(error => notice('无法读取桌面设置：' + error.message));
  syncJobs().catch(error => notice('无法读取附件：' + error.message));
}
