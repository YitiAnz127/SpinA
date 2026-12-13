import { action, el, glyph } from './view-kit.js';

const nativeId = 'native';
const $ = id => document.getElementById(id);
const keyOf = choice => JSON.stringify([choice.id, choice.model || '']);
const nativeChoice = {id:nativeId};
const remembered = key => {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(value)) return value.filter(s => typeof s === 'string');
  } catch {}
  return [];
};
const shortName = item => item.name === item.model ? item.model : [item.name,item.model].filter(Boolean).join(' · ');

export function createModels(desktop) {
  const events = new EventTarget();
  let snapshot, revision = 0;
  async function request(input) {
    const order = ++revision;
    const next = await desktop.query('/api/models',input);
    if (next?.connections && next?.providers && order >= (snapshot?.order || 0)) {
      snapshot = {...next,order};
      events.dispatchEvent(new Event('change'));
    }
    return next;
  }
  return {snapshot:() => snapshot,request,events};
}

// The topic stores opaque connection and model IDs only. Changing the default
// never retargets an existing conversation, even after a restart.
export function createModelMenu({models,topic,native,nativeMode,manage,changed,notify,isRunning}) {
  const trigger = $('chat-account'), popup = $('model-menu'), filter = $('model-filter'), items = $('model-items');
  let draft, selectedKey;
  const favorites = new Set(remembered('spina.models.favorites'));
  let recent = remembered('spina.models.recent');
  function persist(key,values) {
    try { localStorage.setItem(key,JSON.stringify(values)); } catch { notify('本次模型偏好仅在当前窗口保存。'); }
  }
  function defaultChoice() {
    const snap = models.snapshot();
    const c = snap?.connections.find(item => item.id === snap.defaultId);
    return c ? {id:c.id,model:c.model} : nativeChoice;
  }
  function choice(target = topic()) {
    return target ? target.modelChoice || nativeChoice : draft || defaultChoice();
  }
  function describe(ref) {
    if (ref.id === nativeId) {
      const mode = nativeMode();
      return {id:nativeId, name:'OpenAI', model:mode === 'apiKey' ? native()?.model : '',
        title:mode === 'chatgpt' ? 'ChatGPT 套餐' : mode === 'apiKey' ? native()?.model || 'OpenAI' : '连接模型',
        billing:mode === 'chatgpt' ? 'ChatGPT 套餐' : 'API Key 计费',ready:!!mode,tools:true,
        destination:'OpenAI',native:true};
    }
    const c = models.snapshot()?.connections.find(item => item.id === ref.id);
    if (!c || !c.models.includes(ref.model)) return {...ref,ready:false,title:'重新选择模型',name:'连接不可用'};
    const address = new URL(c.baseUrl);
    const tools = c.capabilities[ref.model] === true;
    const destination = c.provider === 'custom' ? address.host : c.provider === 'openrouter' ?
      'OpenRouter 及其模型服务商' : models.snapshot().providers.find(p => p.id === c.provider)?.label || c.name;
    const billing = c.provider === 'openrouter' ? 'OpenRouter 余额' : c.provider === 'custom' ?
      (['localhost','127.0.0.1','[::1]'].includes(address.hostname) ? '本机接口' : '自定义服务') : 'API Key 计费';
    return {...ref,name:c.name,title:ref.model,ready:true,tools,destination,billing,version:c.version};
  }
  const current = target => describe(choice(target));
  function refresh() {
    const item = current();
    trigger.replaceChildren(glyph(item.native ? 'bubble' : 'cpu'),el('span','model-caption', item.title), glyph('chevron-down'));
    trigger.title = item.ready ? [item.name,item.model,item.billing,item.tools ? '研究工具可用' : '仅文本'].filter(Boolean).join(' · ') : '选择模型或添加服务';
    trigger.setAttribute('aria-label','选择对话模型，' + trigger.title);
    const note = $('model-notice');
    note.hidden = !!item.native || !item.ready;
    note.textContent = note.hidden ? '' : [item.name,item.billing,item.tools ?
      '相关证据将发送至 ' + item.destination : '仅文本 · 不读取工作库或附件'].join(' · ');
    if (!popup.hidden) draw();
  }
  function close(focus = false) {
    if (popup.hidden) return;
    popup.hidden = true;
    trigger.setAttribute('aria-expanded','false');
    if (focus) trigger.focus({preventScroll:true});
  }
  function position() {
    if (popup.hidden) return;
    const box = trigger.getBoundingClientRect();
    const margin = 12, gap = 8;
    const above = box.top - margin - gap, below = innerHeight - box.bottom - margin - gap;
    const up = above >= Math.min(360,below);
    popup.style.maxHeight = Math.max(120,up ? above : below) + 'px';
    const left = Math.max(margin,Math.min(innerWidth-margin-popup.offsetWidth,box.left+box.width/2-popup.offsetWidth/2));
    popup.style.left = left+'px';
    popup.style.top = Math.max(margin,up ? box.top-gap-popup.offsetHeight : box.bottom+gap)+'px';
    popup.style.transformOrigin = (box.left + box.width/2 - left)+'px '+(up ? 'bottom' : 'top');
  }
  async function choose(ref) {
    const target = topic(), item = describe(ref);
    close(true);
    if (!item.ready) { manage(); return; }
    if (isRunning()) { notify('请等本次回答结束或停止回答后切换模型。'); return; }
    const previous = choice();
    let from = target?.historyFrom || 0;
    if (target && target.turns.length && previous.id !== ref.id) {
      const share = await askHistory(item);
      if (!share || target !== topic() || isRunning()) return;
      if (share === 'fresh') from = target.turns.length;
    }
    if (target) {
      target.modelChoice = ref;
      target.historyFrom = from;
    } else draft = ref;
    const key = keyOf(ref);
    recent = [key,...recent.filter(k => k !== key)].slice(0,6);
    persist('spina.models.recent',recent);
    changed();
    refresh();
  }
  function askHistory(item) {
    return new Promise(resolve => {
      const dialog = el('dialog','removal-dialog model-switch');
      dialog.setAttribute('aria-labelledby','model-switch-heading');
      const heading = el('h2','','切换到 ' + item.name + '？');
      heading.id = 'model-switch-heading';
      const copy = el('div','removal-description');
      copy.append(el('p','',item.destination + ' · ' + item.billing),
        el('p','','可以从下一条提问开始，也可让新服务读取最近 8 轮对话。历史内容可能包含论文摘录。'));
      const buttons = el('div','sv-actions removal-actions');
      for (const [value,text] of [['cancel','取消'],['share','带上历史'],['fresh','仅新消息']]) {
        buttons.append(action(text,() => dialog.close(value),value === 'fresh' ? 'sv-button sv-primary' : 'sv-button'));
      }
      dialog.append(heading,copy,buttons);
      document.body.append(dialog);
      dialog.onclose = () => {
        dialog.remove();
        resolve(['share','fresh'].includes(dialog.returnValue) ? dialog.returnValue : null);
      };
      dialog.showModal();
    });
  }
  function draw() {
    const snap = models.snapshot();
    const text = filter.value.trim().toLowerCase();
    const refs = [nativeChoice];
    for (const c of snap?.connections || []) for (const model of c.models) refs.push({id:c.id,model});
    const selected = keyOf(choice()), defaultKey = keyOf(defaultChoice());
    const rank = key => favorites.has(key) ? -30 : key === selected ? -20 :
      recent.includes(key) ? recent.indexOf(key)-10 : key === defaultKey ? -1 : 0;
    const matches = refs.map(ref => ({ref,key:keyOf(ref),item:describe(ref)})).filter(({item}) =>
      !text || [item.name,item.model,item.billing,item.destination,item.title].join(' ').toLowerCase().includes(text)
    ).sort((a,b) => rank(a.key)-rank(b.key));
    const nodes = [];
    let last = '';
    for (const {ref,key,item} of matches.slice(0,100)) {
      const group = favorites.has(key) ? '收藏' : key === selected || recent.includes(key) || key === defaultKey ? '常用模型' : item.name;
      if (last !== group) nodes.push(el('div','model-group',last = group));
      const row = el('div','model-row');
      const main = action('',() => choose(ref),'model-select');
      main.setAttribute('aria-pressed',String(key === selected));
      const content = el('span','model-text');
      const label = item.ready ? shortName(item) : (item.native ? '连接 OpenAI' : item.name);
      const desc = item.ready ? [item.billing,item.tools ? '研究工具' : '仅文本',key === defaultKey && '默认'].filter(Boolean).join(' · ') : '登录 ChatGPT 或配置 API Key';
      content.append(el('strong','',label),el('small','',desc));
      main.title = label+' · '+desc;
      main.append(glyph(key === selected ? 'check' : item.native ? 'bubble' : 'cpu'),content);
      row.append(main);
      if (item.ready) {
        const favorite = favorites.has(key);
        const star = action('',() => {
          if (favorite) favorites.delete(key); else favorites.add(key);
          persist('spina.models.favorites',[...favorites]);
          selectedKey = key;
          draw();
        },'model-favorite');
        star.append(glyph('model-star'));
        star.setAttribute('aria-pressed',String(favorite));
        star.title = favorite ? '取消收藏' : '收藏模型';
        star.setAttribute('aria-label',star.title+' '+label);
        if (selectedKey === key) queueMicrotask(() => { star.focus({preventScroll:true}); star.scrollIntoView({block:'nearest'}); });
        row.append(star);
      }
      nodes.push(row);
    }
    selectedKey = null;
    if (!matches.length || matches.length > 100) nodes.push(el('p','model-empty',matches.length ? '共 '+matches.length+' 项，继续输入以缩小范围' : '没有匹配的模型'));
    items.replaceChildren(...nodes);
    position();
  }
  function open() {
    if (!popup.hidden) { close(true); return; }
    if (!models.snapshot()?.connections?.length && !nativeMode()) { manage(); return; }
    filter.value = '';
    popup.hidden = false;
    trigger.setAttribute('aria-expanded','true');
    draw();
    items.scrollTop = 0;
    filter.focus({preventScroll:true});
  }
  trigger.onclick = open;
  filter.oninput = draw;
  $('model-manage').onclick = () => { close(); manage(); };
  popup.addEventListener('keydown', e => {
    if (e.isComposing) return;
    const choices = [...items.querySelectorAll('.model-select')];
    if (e.key === 'Escape') { e.preventDefault(); close(true); }
    if (e.key === 'Enter' && e.target === filter) { e.preventDefault(); choices[0]?.click(); }
    if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const next = choices.indexOf(document.activeElement)+(e.key === 'ArrowDown' ? 1 : -1);
    (next < 0 ? filter : choices[Math.min(choices.length-1,next)])?.focus();
  });
  for (const event of ['pointerdown','focusin']) document.addEventListener(event,e => {
    if (!trigger.contains(e.target) && !popup.contains(e.target)) close();
  },true);
  window.addEventListener('resize',position);
  window.addEventListener('blur',() => close());
  models.events.addEventListener('change',() => {
    if (draft && !describe(draft).ready) draft = undefined;
    refresh();
    changed();
  });
  return {current,refresh,choice,close,reset:() => {draft=undefined;close();}};
}
