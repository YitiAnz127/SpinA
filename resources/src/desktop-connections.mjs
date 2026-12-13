import { createHash, randomUUID } from 'node:crypto';
import { createDesktopVault } from './desktop-vault.mjs';
import { loginOpenRouter } from './desktop-router-login.mjs';
import { listModels, testModel } from './desktop-provider-api.mjs';

const providers = [
  {id:'openrouter',label:'OpenRouter',baseUrl:'https://openrouter.ai/api/v1',suggested:['openrouter/auto']},
  {id:'deepseek',label:'DeepSeek',baseUrl:'https://api.deepseek.com',suggested:['deepseek-flash','deepseek-v4-pro']},
  {id:'qwen',label:'千问 · 阿里云百炼',baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',suggested:['qwen-plus','qwen-flash'],regions:[
    {label:'北京',baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1'},
    {label:'新加坡',baseUrl:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'},
  ]},
  {id:'gemini',label:'Google Gemini',baseUrl:'https://generativelanguage.googleapis.com/v1beta',suggested:['gemini-2.5-flash']},
  {id:'anthropic',label:'Anthropic Claude',baseUrl:'https://api.anthropic.com/v1',suggested:['claude-haiku-4-5']},
  {id:'kimi',label:'Kimi · 月之暗面',baseUrl:'https://api.moonshot.cn/v1',suggested:['kimi-k3.1-pro']},
  {id:'glm',label:'智谱 GLM',baseUrl:'https://open.bigmodel.cn/api/paas/v4',suggested:['glm-4.7']},
  {id:'custom',label:'自定义 OpenAI 兼容接口',baseUrl:'http://127.0.0.1:11434/v1',suggested:[]},
];
const local = url => ['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const validId = id => typeof id === 'string' && /^[a-z0-9_~][a-z0-9_~.:+/-]{0,199}$/i.test(id) && !/^(?:__proto__|constructor|prototype)$/.test(id);
const fingerprint = c => createHash('sha256').update(JSON.stringify([c.provider,c.baseUrl,c.apiKey])).digest('hex');
const conflict = '连接配置已变化，请刷新后重新选择模型。';
const findProvider = id => providers.find(p => p.id === id);

function endpoint(provider, value) {
  const raw = (value || provider.baseUrl).trim();
  let url;
  try { url = new URL(raw); } catch { throw Error('请检查服务地址。'); }
  if (raw.length > 512 || /[?#\s\\]/.test(raw) || url.username || url.password ||
      !(url.protocol === 'https:' || (local(url) && url.protocol === 'http:'))) {
    throw Error('服务地址须使用 HTTPS，本机可使用 HTTP。请勿在地址中填写密钥或查询参数。');
  }
  const base = url.href.replace(/\/+$/,'');
  if (provider.id === 'custom') return base;
  if (base === provider.baseUrl || provider.regions?.some(r => r.baseUrl === base)) return base;
  if (provider.id === 'qwen' && /^https:\/\/[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1|us-east-1|ap-northeast-1)\.maas\.aliyuncs\.com\/compatible-mode\/v1$/.test(base)) return base;
  throw Error('此服务仅接受官方地址。其他地址请另建自定义连接。');
}

function current(state,input) {
  const item = state.connections.find(c => c.id === input.id);
  if (!item || (input.version != null && input.version !== item.version)) throw Error(conflict);
  return item;
}
function parseConnection(state, input, oauthKey) {
  const prior = input.id ? current(state,input) : null;
  const spec = findProvider(input.provider);
  if (!spec) throw Error('服务商不可用。');
  const baseUrl = endpoint(spec,input.baseUrl);
  if (prior && (prior.provider !== spec.id || prior.baseUrl !== baseUrl)) throw Error('更改服务地址需要新建连接，原密钥不会转发。');
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 48 || /[\x00-\x1f\x7f]/.test(name)) throw Error('请输入不超过 48 个字符的连接名称。');
  const model = String(input.model || '').trim();
  if (input.action !== 'discover' && (!validId(model) || (spec.id === 'gemini' && !/^[\w.-]+$/.test(model)))) throw Error('模型 ID 格式不正确。');
  if (prior?.authMode === 'oauth' && input.apiKey) throw Error('浏览器授权的连接不能替换为 API Key，请另建连接。');
  const apiKey = oauthKey || input.apiKey?.trim() || prior?.apiKey || '';
  if (!apiKey && input.action !== 'oauth' && !(spec.id === 'custom' && local(baseUrl))) throw Error('请填写此服务的 API Key。');
  if (apiKey && !/^[\x21-\x7e]{1,4096}$/.test(apiKey)) throw Error('密钥格式无效，请检查空格或换行。');
  const authMode = oauthKey || prior?.authMode === 'oauth' ? 'oauth' : apiKey ? 'apiKey' : 'local';
  const models = [...new Set([model, ...(Array.isArray(input.models) ? input.models : prior?.models || [])].filter(validId))].slice(0,1000);
  if ((apiKey.length >= 8 && [baseUrl,name,...models].some(value => value.includes(apiKey))) ||
      [name,baseUrl,...models].some(s => /(?:^|\/)sk-[\w-]{14,}/i.test(s))) throw Error('请仅在密钥输入框填写密钥。');
  if (state.connections.some(c => c.id !== prior?.id && c.name.toLowerCase() === name.toLowerCase()))
    throw Error('已有同名连接，请换一个易于区分的名称。');
  return {id:prior?.id || randomUUID(),version:randomUUID(),provider:spec.id,name,baseUrl,authMode,model,models,apiKey};
}

function checkState(state) {
  if (!Array.isArray(state?.connections) || !state.connections.every(c => c && findProvider(c.provider) &&
      typeof c.name === 'string' && typeof c.apiKey === 'string' && c.id && c.version && validId(c.model) &&
      Array.isArray(c.models) && c.models.includes(c.model) && c.models.every(validId) && c.capabilities &&
      endpoint(findProvider(c.provider),c.baseUrl) === c.baseUrl) ||
      !(state.defaultId === 'native' || state.connections.some(c => c.id === state.defaultId))) {
    throw Error('模型配置格式异常，未覆盖本机配置。');
  }
  return state;
}
function snapshot(state) {
  return {defaultId:state.defaultId,providers,connections:state.connections.map(c => ({
    id:c.id,version:c.version,name:c.name,provider:c.provider,baseUrl:c.baseUrl,authMode:c.authMode,
    hasKey:Boolean(c.apiKey),models:c.models,model:c.model,capabilities:c.capabilities,
    tested:Object.hasOwn(c.capabilities,c.model),tools:c.capabilities[c.model] === true,
  }))};
}

// The WebView sees identifiers and per-model capabilities only. A tool check is
// valid for one endpoint, credential and model; it cannot migrate to a new key.
export function createDesktopConnections({stateDir,vault = createDesktopVault(stateDir),
    fetchImpl = globalThis.fetch, login = loginOpenRouter}) {
  const lifetime = new AbortController(), tests = new Map(), sessions = new Map();
  let state, loading, authorization, tail = Promise.resolve();
  async function read() {
    lifetime.signal.throwIfAborted();
    if (state) return state;
    loading ??= vault.read().then(value => state = checkState(value ?? {defaultId:'native',connections:[]}))
      .finally(() => { loading = undefined; });
    return loading;
  }
  function commit(input,oauthKey,signal) {
    const task = tail.then(async () => {
      const before = await read();
      signal?.throwIfAborted();
      let {defaultId} = before;
      const connections = [...before.connections];
      let invalidated;
      if (input.action === 'default') {
        defaultId = input.id === 'native' ? 'native' : current(before,input).id;
      } else if (input.action === 'remove') {
        const item = current(before,input);
        connections.splice(connections.indexOf(item),1);
        if (defaultId === item.id) defaultId = 'native';
        invalidated = item.id;
      } else {
        const c = parseConnection(before,input,oauthKey);
        const old = input.id ? current(before,input) : null;
        const fingerprintNow = fingerprint(c);
        const caps = old && fingerprint(old) === fingerprintNow ? {...old.capabilities} : {};
        for (const model of c.models) {
          const result = tests.get(fingerprintNow + ':' + model);
          if (result && Date.now() < result.until) caps[model] = result.tools;
        }
        c.capabilities = Object.fromEntries(c.models.filter(m => Object.hasOwn(caps,m)).map(m => [m,caps[m]]));
        if (old) {
          invalidated = old.id;
          connections[connections.indexOf(old)] = c;
        } else connections.push(c);
        if (input.makeDefault === true) defaultId = c.id;
      }
      const next = checkState({defaultId,connections});
      await vault.write(next);
      state = next;
      if (invalidated) {
        sessions.get(invalidated)?.abort();
        sessions.delete(invalidated);
      }
      return snapshot(next);
    });
    tail = task.catch(() => {});
    return task;
  }
  async function run(input) {
    if (input?.action === 'cancelOAuth') { authorization?.abort(); return {cancelled:true}; }
    switch (input?.action) {
      case 'list': return snapshot(await read());
      case 'default': case 'remove': case 'save': return commit(input);
      case 'discover': case 'test': {
        const c = parseConnection(await read(),input);
        const signal = AbortSignal.any([lifetime.signal,AbortSignal.timeout(60000)]);
        if (input.action === 'discover') return {models:(await listModels(fetchImpl,c,signal)).filter(validId).slice(0,1000)};
        const key = fingerprint(c) + ':' + c.model;
        tests.delete(key);
        const result = await testModel(fetchImpl,c,c.model,signal);
        if (tests.size >= 500) tests.delete(tests.keys().next().value);
        tests.set(key,{tools:result.tools === true,until:Date.now()+3600000});
        return result;
      }
      case 'oauth': {
        if (input.provider !== 'openrouter' || input.apiKey) throw Error('请选择 OpenRouter 浏览器授权。');
        if (authorization) throw Error('已有授权正在进行。');
        const operation = authorization = new AbortController();
        const signal = AbortSignal.any([operation.signal,lifetime.signal]);
        try {
          parseConnection(await read(),input);
          signal.throwIfAborted();
          const key = await login({signal,fetchImpl});
          signal.throwIfAborted();
          if (!key) throw Error('未获得有效授权。');
          return await commit(input,key,signal);
        } catch (error) {
          if (signal.aborted) throw Error('已取消 OpenRouter 授权。');
          throw error;
        } finally { authorization = null; }
      }
      default: throw Error('未知的连接操作。');
    }
  }
  async function resolveConnection(input) {
    const c = current(await read(),input);
    if (c.version !== input.version || !c.models.includes(input.model)) throw Error(conflict);
    if (!sessions.has(c.id)) sessions.set(c.id,new AbortController());
    return { ...c,model:input.model,tools:c.capabilities[input.model] === true,signal:sessions.get(c.id).signal };
  }
  async function close() {
    lifetime.abort();
    for (const session of sessions.values()) session.abort();
    await tail;
  }
  return {run,resolveConnection,close};
}
