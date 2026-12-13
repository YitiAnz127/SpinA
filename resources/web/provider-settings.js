import { action, el, field, glyph } from './view-kit.js';
import { bindPicker } from './picker.js';
import { progress } from './motion.js';

const nativeId = 'native';
const routerId = 'openrouter';
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const message = error => error?.message || String(error);
function statusLine() {
  const node = el('div', 'sv-meta provider-status');
  node.setAttribute('role', 'status');
  return node;
}

function mark(name) {
  const icon = el('span', 'provider-symbol');
  icon.append(glyph(name));
  return icon;
}

function capability(tested, tools) {
  return tools ? '已验证工具调用' : tested ? '支持文本对话，未验证工具调用' : '未测试 · 仅文本对话';
}

function connectionLabel(connection) {
  if (connection.provider === 'custom') return connection.baseUrl;
  if (connection.authMode === 'oauth') return '账号授权 · OpenRouter 余额';
  return 'API Key 计费';
}

// Keep the native ChatGPT and OpenAI API Key controls mounted while other
// connections are edited. A browser authorization may complete at any time.
export function renderProviderSettings(section, context, signal) {
  const { models } = context;
  section.classList.add('provider-settings');
  const heading = el('header', 'sv-heading-row');
  const add = action('添加服务', () => edit());
  add.prepend(glyph('plus'));
  add.disabled = true;
  heading.append(el('h2', '', '模型与服务'), add);
  const intro = el('p', 'sv-meta', '默认服务用于新对话。原版 Pi 会话、论文蒸馏和核验沿用各自的配置。');
  const status = statusLine();
  const editor = el('div');
  const native = el('section', 'provider-row');
  const top = el('div', 'sv-heading-row');
  const title = el('strong', 'provider-name', 'OpenAI');
  title.prepend(mark('bubble'));
  const nativeActions = el('div', 'sv-actions');
  const nativeBody = el('div', 'provider-native');
  top.append(title, nativeActions);
  native.append(top, nativeBody);
  const rows = el('div', 'provider-list');
  const retry = action('重新读取服务', load, 'sv-link');
  retry.hidden = true;
  section.append(heading, intro, status, retry, editor, native, rows);
  if (!models) {
    add.hidden = true;
    status.textContent = '其他模型服务暂不可用。请重新打开 SpinA。';
    return nativeBody;
  }

  let snapshot, active, switching = false;
  function buttonFor(id, version) {
    if (snapshot.defaultId === id) {
      const badge = el('span', 'provider-default', '新对话默认');
      badge.prepend(glyph('check'));
      return badge;
    }
    const btn = action('设为默认', async () => {
      if (switching || active) return;
      switching = btn.disabled = true;
      try {
        await models.request({action:'default', id, ...(version ? {version} : {})});
        if (!signal.aborted) status.textContent = '已设为新对话的默认服务。';
      } catch (error) {
        if (!signal.aborted) status.textContent = message(error);
      } finally {
        switching = false;
        if (!signal.aborted) refresh();
      }
    }, 'sv-link');
    btn.disabled = switching || !!active;
    return btn;
  }
  function refresh() {
    snapshot = models.snapshot();
    if (!snapshot?.providers?.length || signal.aborted) return;
    add.disabled = !!active || switching;
    nativeActions.replaceChildren(buttonFor(nativeId));
    rows.replaceChildren();
    for (const item of snapshot.connections) {
      const entry = el('section', 'provider-row provider-saved');
      const info = el('div', 'sv-paper-main');
      const label = snapshot.providers.find(p => p.id === item.provider)?.label || item.provider;
      const name = el('strong', 'provider-name', item.name);
      name.prepend(mark(item.provider === 'custom' ? 'cpu' : 'aperture'));
      info.append(name, el('span','sv-meta', [label !== item.name && label, item.model, connectionLabel(item)]
        .filter(Boolean).join(' · ')), el('span','sv-meta',capability(item.tested, item.tools)));
      const buttons = el('div','sv-actions');
      const open = action('管理', () => edit(item));
      open.disabled = !!active || switching;
      open.setAttribute('aria-label','管理 ' + item.name);
      buttons.append(buttonFor(item.id,item.version), open);
      entry.append(info,buttons);
      rows.append(entry);
    }
  }
  function edit(connection) {
    if (active || switching || !snapshot) return;
    status.textContent = '';
    const ctrl = active = new AbortController();
    function done(text = '') {
      ctrl.abort();
      active = undefined;
      editor.replaceChildren();
      refresh();
      status.textContent = text;
      add.focus();
    }
    refresh();
    renderEditor(editor, snapshot, models, connection, ctrl.signal, done);
  }
  async function load() {
    retry.hidden = true;
    try {
      if (!models.snapshot()?.providers?.length) await models.request({action:'list'});
      if (!signal.aborted) { refresh(); status.textContent = ''; }
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = '无法读取服务。' + message(error);
      retry.hidden = false;
    }
  }
  models.events.addEventListener('change', refresh, {signal});
  signal.addEventListener('abort', () => active?.abort(), {once:true});
  load();
  return nativeBody;
}

function renderEditor(host, snapshot, models, saved, signal, done) {
  const form = el('form','provider-editor glass');
  form.autocomplete = 'off';
  const title = el('h3','',saved ? '管理服务' : '添加服务');
  const close = action('', () => done(), 'icon-button');
  close.setAttribute('aria-label','关闭服务设置');
  close.append(glyph('x'));
  const header = el('div','sv-heading-row');
  header.append(title,close);
  const controls = el('fieldset','provider-controls');
  const top = el('div','provider-fields');
  const providerField = el('label','sv-field','服务商');
  const provider = el('select');
  provider.name = 'provider';
  for (const entry of snapshot.providers) provider.add(new Option(entry.label,entry.id));
  if (saved) provider.value = saved.provider;
  provider.disabled = !!saved;
  providerField.append(provider);
  bindPicker(provider,'服务商');
  const nameField = field('连接名称','name',{maxLength:48, autocomplete:'off'});
  const name = nameField.lastElementChild;
  top.append(providerField,nameField);
  const body = el('div','provider-fields');
  const actions = el('div','provider-footer');
  const status = statusLine();
  const cancelLogin = action('取消授权', async () => {
    cancelLogin.disabled = true;
    try { await models.request({action:'cancelOAuth'}); }
    catch (error) { if (!signal.aborted) status.textContent = message(error); }
    finally { cancelLogin.disabled = false; }
  });
  cancelLogin.hidden = true;
  const setDefault = el('label','provider-check');
  const makeDefault = el('input');
  makeDefault.type = 'checkbox';
  makeDefault.name = 'makeDefault';
  makeDefault.checked = makeDefault.disabled = !!saved && snapshot.defaultId === saved.id;
  setDefault.append(makeDefault,'设为新对话默认服务');
  const discard = action('取消', () => done());
  const save = el('button', 'sv-button sv-primary', '保存连接');
  save.type = 'submit';
  const confirm = el('div', 'provider-confirm');
  confirm.hidden = true;
  if (saved) {
    const remove = action('移除连接', () => {
      confirm.hidden = false;
      restore.focus();
    }, 'sv-link provider-remove');
    const restore = action('保留连接', () => { confirm.hidden = true; remove.focus(); });
    const accept = action('确认移除', () => request('remove'), 'sv-button provider-remove');
    const warning = '移除后会清除此连接在本机的配置和凭据。'
      + (saved.authMode === 'oauth' ? '如需撤销授权，请前往 OpenRouter 管理密钥。' : '')
      + (snapshot.defaultId === saved.id ? '新对话将默认选中 OpenAI。' : '');
    confirm.append(el('p','sv-meta',warning), restore, accept);
    actions.append(remove);
  }
  const right = el('div','sv-actions');
  right.append(discard,save);
  actions.append(right);
  controls.append(top,body,setDefault,actions,confirm);
  form.append(header,controls,status,cancelLogin);
  host.replaceChildren(form);
  let entry, key, address, model, picker, count, catalog, check, test, discover;
  let pending = '', browser = false;
  signal.addEventListener('abort', () => {
    if (key) key.value = '';
    if (pending === 'oauth') models.request({action:'cancelOAuth'}).catch(() => {});
  },{once:true});

  function endpoint() {
    return address?.value.trim() ?? saved?.baseUrl ?? entry.baseUrl;
  }
  function modelOptions(filter = '') {
    const needle = filter.trim().toLowerCase();
    const matching = catalog.filter(id => id.toLowerCase().includes(needle));
    picker.replaceChildren(new Option('选择模型',''), ...matching.slice(0,80).map(id => new Option(id,id)));
    picker.disabled = matching.length === 0;
    picker.dispatchEvent(new Event('change'));
    count.textContent = !catalog.length ? '可手动填写模型 ID。'
      : !matching.length ? '列表里没有匹配项，也可以直接填写模型 ID。'
      : (matching.length > 80 ? '显示前 80 个，共 ' + matching.length + ' 个。' : '')
        + '输入部分名称可筛选，也可手填模型 ID。';
  }
  function updateCapability() {
    status.replaceChildren();
    const verified = !key.value && saved && Object.hasOwn(saved.capabilities || {}, model.value.trim());
    check.textContent = verified ? capability(true, saved.capabilities[model.value.trim()])
      : '通过工具调用测试后，模型才能检索工作库、读取所选附件。';
  }
  function setup() {
    if (key) key.value = '';
    entry = snapshot.providers.find(p => p.id === provider.value);
    const names = new Set(snapshot.connections.map(c => c.name.toLowerCase()));
    let suggested = entry.label;
    for (let i = 2; names.has(suggested.toLowerCase()); i++) suggested = entry.label + ' ' + i;
    name.value = saved?.name || suggested;
    address = null;
    catalog = [...new Set([saved?.model,...(saved?.models || []),...(entry.suggested || [])].filter(Boolean))];
    body.replaceChildren();
    browser = entry.id === routerId && (!saved || saved.authMode === 'oauth');
    const method = el('div','appearance-choices provider-method');
    method.setAttribute('role','group');
    method.setAttribute('aria-label','授权方式');
    if (entry.id === routerId && !saved) {
      for (const [value,label] of [['oauth','浏览器授权'],['apiKey','API Key']]) {
        const button = action(label, () => {
          browser = value === 'oauth';
          key.value = '';
          showMethod();
        },'');
        button.dataset.method = value;
        method.append(button);
      }
      body.append(method);
    }
    if (entry.id === 'custom' || entry.regions?.length) {
      const base = field('服务地址（Base URL）','baseUrl',{type:'url',autocomplete:'off',spellcheck:false,
        value:saved?.baseUrl || entry.baseUrl || '',maxLength:512,readOnly:!!saved,
        placeholder:entry.id === 'custom' ? 'http://127.0.0.1:11434/v1' : '填写官方完整地址'});
      address = base.lastElementChild;
      base.classList.add('provider-wide');
      body.append(base);
      if (saved) body.append(el('p','sv-meta provider-wide provider-hint','如需更改地址，请添加新服务。'));
      if (entry.regions?.length && !saved) {
        const regions = el('div','sv-actions provider-wide provider-regions');
        for (const region of entry.regions) regions.append(action(region.label, () => {
          address.value = region.baseUrl;
          address.dispatchEvent(new Event('input'));
          address.focus();
        }, 'sv-link'));
        body.append(regions);
      }
      address.addEventListener('input', () => {
        const cleared = !!key.value;
        key.value = '';
        catalog = entry.suggested || [];
        modelOptions();
        updateCapability();
        if (cleared) status.textContent = '已更改服务地址，请重新输入密钥。';
      });
    }
    const keyField = field('API Key','apiKey',{type:'password',autocomplete:'new-password',spellcheck:false,
      maxLength:4096, required:false, placeholder:saved?.hasKey ? '已保存，留空沿用原密钥' :
        entry.id === 'custom' ? '本机服务可留空' : '填写服务商提供的密钥'});
    key = keyField.lastElementChild;
    key.addEventListener('input',updateCapability);
    keyField.classList.add('provider-wide');
    const modelField = field('模型 ID','model',{maxLength:200,autocomplete:'off',spellcheck:false,
      value:saved?.model || entry.suggested?.[0] || (entry.id === routerId ? 'openrouter/auto' : '')});
    model = modelField.lastElementChild;
    const options = el('div','provider-picker');
    picker = el('select');
    picker.name = 'listedModel';
    picker.append(new Option('选择模型',''));
    options.append(picker);
    bindPicker(picker, '选择模型');
    picker.addEventListener('change', () => {
      if (!picker.value) return;
      model.value = picker.value;
      modelOptions();
      updateCapability();
    });
    model.addEventListener('input', () => {
      modelOptions(model.value);
      updateCapability();
    });
    count = el('p','sv-meta provider-wide provider-hint');
    discover = action('获取模型', () => request('discover'));
    options.append(discover);
    const target = el('p','sv-meta provider-wide');
    const tests = el('div','provider-testing provider-wide');
    check = el('div','sv-meta');
    test = action('测试连接', () => request('test'));
    tests.append(el('p','sv-meta','测试只发送简短示例，不含项目资料。最多两次请求，可能计费。'),test,check);
    const reauth = action('重新授权 OpenRouter', () => request('oauth'));
    reauth.hidden = !browser || !saved;
    body.append(keyField,modelField,options,count,target,tests,reauth);
    function showMethod() {
      for (const b of method.children) b.setAttribute('aria-pressed',String(browser === (b.dataset.method === 'oauth')));
      keyField.hidden = key.disabled = browser;
      tests.hidden = discover.hidden = browser && !saved;
      save.textContent = browser && !saved ? '登录 OpenRouter 并保存' : '保存连接';
      target.textContent = entry.id === routerId
        ? '提问时，消息与所需资料会经 OpenRouter 转给模型提供方，使用你的 OpenRouter 余额。'
          + (browser && !saved ? '请先完成浏览器授权，之后在「管理」中获取模型和测试工具。' : '')
        : entry.id === 'custom' ? '对话资料将发往上方地址。仅本机可用 HTTP，远程服务需 HTTPS，费用以服务端为准。'
        : '对话资料将发往 ' + entry.label + '，按该平台的 API 用量计费。';
      updateCapability();
    }
    modelOptions();
    showMethod();
  }
  function payload(action) {
    const ref = saved ? {id:saved.id,version:saved.version} : {};
    if (action === 'remove') return {action,...ref};
    const baseUrl = endpoint();
    if (address) {
      let parsed;
      try { parsed = new URL(baseUrl); }
      catch { throw new Error('请填写完整的服务地址。'); }
      const local = localHosts.has(parsed.hostname);
      if (parsed.username || parsed.password || parsed.search || parsed.hash ||
        !(parsed.protocol === 'https:' || (local && parsed.protocol === 'http:')))
        throw new Error('请使用不含账号、密码、查询参数或片段的 HTTPS 地址。本机也可以使用 HTTP。');
    }
    if (!name.value.trim()) throw new Error('请填写连接名称。');
    if (action !== 'discover' && !model.value.trim()) throw new Error('请填写模型 ID。');
    const apiKey = !browser && key.value.trim();
    const optionalKey = entry.id === 'custom' && localHosts.has(new URL(baseUrl).hostname);
    if (!browser && !apiKey && !saved?.hasKey && !optionalKey) throw new Error('请填写 API Key。');
    const input = {action,...ref, provider:entry.id, name:name.value.trim(), model:model.value.trim(),
      baseUrl, ...(apiKey ? {apiKey} : {})};
    if (action === 'save' || action === 'oauth') {
      input.models = [...new Set([input.model,...catalog])].slice(0,1000);
      input.makeDefault = makeDefault.checked;
    }
    return input;
  }
  async function request(action) {
    if (pending || signal.aborted) return;
    const loading = { save:'保存连接', discover:'获取模型', test:'验证工具调用', remove:'移除连接',
      oauth:'请在浏览器中授权 OpenRouter' };
    try {
      const input = payload(action);
      pending = action;
      controls.disabled = close.disabled = true;
      cancelLogin.hidden = action !== 'oauth';
      status.replaceChildren(progress(loading[action]));
      const result = await models.request(input);
      if (signal.aborted) return;
      if (action === 'discover') {
        catalog = [...new Set(result.models)];
        if (!model.value && catalog.length) model.value = catalog[0];
        modelOptions();
        status.textContent = catalog.length ? '获取到 ' + catalog.length + ' 个模型。选择后请保存。'
          : '未返回可用模型，请手动填写模型 ID。';
      } else if (action === 'test') {
        check.textContent = capability(true,result.tools);
        status.textContent = result.tools ? '测试通过。保存后可使用检索和附件工具。'
          : '文本请求成功，工具调用未通过。保存后可用于普通对话。';
      } else {
        pending = '';
        const removed = saved?.id === snapshot.defaultId ? '连接已移除。新对话默认选中 OpenAI。' : '连接已移除。';
        done(action === 'remove' ? removed : action === 'oauth' ? 'OpenRouter 已授权并保存。可在「管理」中测试模型。' :
          makeDefault.checked ? '已保存为新对话的默认服务。' : '连接已保存。可在对话框中选择模型。');
      }
    } catch (error) {
      if (!signal.aborted) status.textContent = message(error);
    } finally {
      pending = '';
      controls.disabled = close.disabled = false;
      cancelLogin.hidden = true;
    }
  }
  provider.addEventListener('change', setup);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!confirm.hidden) { confirm.querySelector('button').focus(); return; }
    request(browser && !saved ? 'oauth' : 'save');
  });
  form.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || pending) return;
    event.preventDefault();
    if (!confirm.hidden) confirm.querySelector('button').click();
    else done();
  });
  setup();
  (saved ? name : providerField.querySelector('.picker-trigger')).focus({preventScroll:true});
  header.scrollIntoView({block:'nearest'});
}
