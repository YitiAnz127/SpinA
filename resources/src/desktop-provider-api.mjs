import { randomUUID } from 'node:crypto';

// Desktop research uses Responses-style calls. Translate one turn at a time, keeping
// provider-native reasoning and signatures transient and out of history and diagnostics.
const nativeCalls = new WeakMap();
const modelPattern = /^[a-z0-9_~][a-z0-9_~.:+/-]{0,199}$/i;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const malformed = () => new Error('服务返回了不完整或无法识别的结果，请核对模型和接口类型。');
const shorten = () => new Error('模型输出达到上限，请缩小问题范围后重试。');
const limit = 16 * 1024 * 1024;
const connectionError = status => {
  const reason = {
    400:'请核对模型和请求参数', 401:'密钥无效或授权已过期', 402:'账户余额不足',
    403:'当前账户无权访问', 404:'找不到接口或模型', 413:'请求内容过长', 422:'模型或请求参数不受支持',
    429:'已达到速率或额度限制',
  }[status] || '服务暂时不可用';
  return Object.assign(new Error('模型服务 · HTTP ' + status + ' · ' + reason + '。'), {status});
};

function headers({provider,apiKey}) {
  const h = {Accept:'application/json','Content-Type':'application/json'};
  if (provider === 'anthropic') {
    h['x-api-key'] = apiKey;
    h['anthropic-version'] = '2023-06-01';
  } else if (provider === 'gemini') h['x-goog-api-key'] = apiKey;
  else if (apiKey) h.Authorization = 'Bearer ' + apiKey;
  return h;
}

async function json(fetchImpl, connection, path, body, signal) {
  const requestSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(body ? 180000 : 20000)]);
  let response;
  try {
    requestSignal.throwIfAborted();
    response = await fetchImpl(connection.baseUrl.replace(/\/+$/, '') + path, {
      method:body ? 'POST' : 'GET', headers:headers(connection),
      body:body ? JSON.stringify(body) : undefined, redirect:'error', signal:requestSignal,
    });
    requestSignal.throwIfAborted();
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw malformed();
    }
    if (Number(response.headers?.get('content-length')) > limit) {
      await response.body?.cancel().catch(() => {});
      throw malformed();
    }
    // Count decompressed bytes as well as the declared size.
    const buffers = [];
    let size = 0;
    for await (const bytes of response.body) {
      if ((size += bytes.length) > limit) throw malformed();
      buffers.push(bytes);
    }
    requestSignal.throwIfAborted();
    const data = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    if (!object(data) || data.error) throw malformed();
    return data;
  } catch {
    // Provider bodies, fetch diagnostics and AbortSignal.reason can all contain credentials.
    if (requestSignal.aborted) throw new Error(requestSignal.reason?.name === 'TimeoutError' ? '模型服务请求超时。' : '已停止请求。');
    if (!response) throw new Error('无法连接模型服务，请检查网络或接口地址。');
    if (!response.ok) throw connectionError(response.status);
    throw malformed();
  }
}

export async function listModels(fetchImpl,connection,signal) {
  const ids = new Set(), seen = new Set();
  const {provider} = connection;
  let path = provider === 'openrouter' ? '/models/user' : '/models';
  while (path && !seen.has(path) && seen.size < 10) {
    seen.add(path);
    const data = await json(fetchImpl,connection,path,null,signal);
    const rows = provider === 'gemini' ? data.models : data.data;
    if (!Array.isArray(rows)) throw new Error('接口未提供模型列表，可手动填写模型 ID。');
    for (const item of rows) {
      if (!object(item)) continue;
      if (Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) continue;
      if (provider === 'gemini' && typeof item.name !== 'string') continue;
      const id = provider === 'gemini' ? item.name.replace(/^models\//,'') : item.id;
      if (typeof id !== 'string' || !modelPattern.test(id)) continue;
      if (connection.apiKey?.length >= 8 && id.includes(connection.apiKey)) continue;
      if (provider === 'gemini' && !/^[\w.-]+$/.test(id)) continue;
      if (/(?:^|[/.:-])(?:embedding|embeddings|rerank|moderation|tts|asr|whisper|image|imagen|veo)(?:[/.:-]|$)/i.test(id)) continue;
      ids.add(id);
    }
    path = null;
    if (provider === 'anthropic' && data.has_more && typeof data.last_id === 'string')
      path = '/models?after_id=' + encodeURIComponent(data.last_id);
    if (provider === 'gemini' && typeof data.nextPageToken === 'string' && data.nextPageToken)
      path = '/models?pageToken=' + encodeURIComponent(data.nextPageToken);
  }
  return [...ids];
}

// No persisted message can replay arbitrary native data. Only assistant items just
// emitted by this adapter have a matching in-memory entry. Parallel calls belong to
// one assistant turn and one group of results in Messages and generateContent.
function history(input,connection,model) {
  const {provider} = connection;
  const result = [];
  const pending = new Map();
  for (const item of input) {
    if (item.type === 'function_call') {
      const turn = nativeCalls.get(item);
      if (!turn || turn.provider !== provider || turn.model !== model || turn.baseUrl !== connection.baseUrl ||
          connection.tools === false) throw malformed();
      if (!pending.size) result.push(turn.assistant);
      pending.set(item.call_id, {turn,name:item.name});
    } else if (item.type === 'function_call_output') {
      const match = pending.get(item.call_id);
      if (!match || typeof item.output !== 'string') throw malformed();
      pending.delete(item.call_id);
      if (provider === 'anthropic' || provider === 'gemini') {
        if (result.at(-1) === match.turn.assistant) result.push(provider === 'gemini' ?
          {role:'user',parts:[]} : {role:'user',content:[]});
        if (provider === 'anthropic') {
          result.at(-1).content.push({type:'tool_result',tool_use_id:item.call_id,content:item.output});
        } else {
          const original = match.turn.assistant.parts.find(p => p.functionCall?.id === item.call_id);
          const id = original?.functionCall?.id;
          result.at(-1).parts.push({functionResponse:{...(id ? {id} : {}), name:match.name,response:{output:item.output}}});
        }
      } else result.push({role:'tool',tool_call_id:item.call_id,content:item.output});
    } else {
      if (pending.size || !['assistant','user'].includes(item.role) || typeof item.content !== 'string') throw malformed();
      result.push(provider === 'gemini' ?
        {role:item.role === 'assistant' ? 'model' : 'user',parts:[{text:item.content}]} :
        {role:item.role,content:item.content});
    }
  }
  if (pending.size) throw malformed();
  return result;
}

function requestBody(connection,body) {
  const {provider} = connection;
  const {model,tool_choice:choice,max_output_tokens:max} = body;
  if (typeof model !== 'string' || !modelPattern.test(model)) throw new Error('无效的模型 ID。');
  const messages = history(body.input,connection,model);
  const tools = connection.tools === false || choice === 'none' ? [] :
    (body.tools ?? []).filter(t => !choice?.name || t.name === choice.name);
  const required = tools.length && (choice === 'required' || choice?.name);
  // Several thinking models reject forced tool_choice. Restrict their available
  // tools, request the call explicitly and still enforce it in desktop research.
  let system = body.instructions || '';
  if (required) system += '\nBefore answering, call ' + (choice.name || 'one of the supplied tools') + ' now.';
  if (provider === 'anthropic') {
    const data = {model,messages,system,max_tokens:max || 8192};
    if (tools.length) data.tools = tools.map(({name,description,parameters}) => ({name,description,input_schema:parameters}));
    return ['/messages',data];
  }
  if (provider === 'gemini') {
    if (!/^[\w.-]+$/.test(model)) throw new Error('无效的 Gemini 模型 ID。');
    const data = {systemInstruction:{parts:[{text:system}]},contents:messages};
    if (max) data.generationConfig = {maxOutputTokens:max};
    if (tools.length) {
      data.tools = [{functionDeclarations:tools.map(({name,description,parameters}) =>
        ({name,description,parametersJsonSchema:parameters}))}];
      data.toolConfig = {functionCallingConfig:{mode:required ? 'ANY' : 'AUTO'}};
    }
    return ['/models/'+model+':generateContent',data];
  }
  const data = {model,messages:[{role:'system',content:system},...messages]};
  if (max) data[provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = max;
  if (tools.length) {
    data.tools = tools.map(({name,description,parameters}) => ({type:'function',function:{name,description,parameters}}));
    if (provider === 'openrouter') data.provider = {require_parameters:true};
  }
  return ['/chat/completions',data];
}

function parseTurn(provider,data) {
  if (provider === 'anthropic') {
    if (data.stop_reason === 'max_tokens') throw shorten();
    if (!['end_turn','tool_use','stop_sequence'].includes(data.stop_reason) ||
        !Array.isArray(data.content) || !data.content.every(object)) throw malformed();
    const calls = data.content.filter(p => p.type === 'tool_use');
    if (data.stop_reason === 'tool_use' && !calls.length) throw malformed();
    return {assistant:{role:'assistant',content:data.content},calls:calls.map(c => ({id:c.id,name:c.name,args:c.input})),
      text:data.content.filter(p => p.type === 'text').map(p => p.text).join('\n')};
  }
  if (provider === 'gemini') {
    const first = data.candidates?.[0];
    if (first?.finishReason === 'MAX_TOKENS') throw shorten();
    if (first?.finishReason !== 'STOP' || !Array.isArray(first.content?.parts) || !first.content.parts.every(object)) throw malformed();
    const parts = first.content.parts;
    return {assistant:{role:'model',parts},calls:parts.filter(p => p.functionCall).map(p => p.functionCall),
      text:parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('\n')};
  }
  const first = data.choices?.[0];
  if (first?.finish_reason === 'length') throw shorten();
  const message = first?.message;
  if (!['stop','tool_calls'].includes(first?.finish_reason) || !object(message)) throw malformed();
  const toolCalls = message.tool_calls ?? [];
  if (!Array.isArray(toolCalls) || !toolCalls.every(object) || (!toolCalls.length && first.finish_reason === 'tool_calls')) throw malformed();
  const assistant = {role:'assistant',content:message.content ?? null,tool_calls:toolCalls};
  for (const field of ['reasoning_content','reasoning_details','reasoning']) {
    if (message[field] != null) assistant[field] = message[field];
  }
  return {assistant,calls:toolCalls.map(c => ({id:c.id,name:c.function?.name,args:c.function?.arguments})),
    text:typeof message.content === 'string' ? message.content : ''};
}

export async function providerRequest(fetchImpl,connection,body,signal) {
  const [path,request] = requestBody(connection,body);
  const data = await json(fetchImpl,connection,path,request,signal);
  const {assistant,calls,text} = parseTurn(connection.provider,data);
  if (!calls.length) {
    if (!text.trim()) throw malformed();
    const key = connection.apiKey;
    const visible = key?.length >= 8 ? text.replaceAll(key,'[已隐藏]') : text;
    return [{type:'message',role:'assistant',content:[{type:'output_text',text:visible}]}];
  }
  if (!request.tools || calls.length > 8) throw malformed();
  const turn = {assistant,provider:connection.provider,baseUrl:connection.baseUrl,model:body.model};
  const ids = new Set();
  return calls.map(call => {
    const id = call.id ?? (connection.provider === 'gemini' ? randomUUID() : undefined);
    if (typeof call.name !== 'string' || !/^[\w-]{1,128}$/.test(call.name) || !id || typeof id !== 'string' ||
      id.length > 512 || ids.has(id) || (body.tool_choice?.name && call.name !== body.tool_choice.name)) throw malformed();
    ids.add(id);
    const args = call.args ?? {};
    const item = {type:'function_call',call_id:id,name:call.name,
      arguments:typeof args === 'string' ? args : JSON.stringify(args)};
    nativeCalls.set(item,turn);
    return item;
  });
}

export async function testModel(fetchImpl,connection,model,signal) {
  // The real user and their project are never used as a probe. At most two short
  // model requests: a tool round trip, or plain chat if the tool format was rejected.
  const tool = {type:'function',name:'spina_ping',description:'Return a short connectivity check code.',
    parameters:{type:'object',properties:{},additionalProperties:false}};
  const probe = {model,instructions:'This is a connection test. Call spina_ping once, then repeat only the returned code.',
    input:[{role:'user',content:'Call spina_ping now.'}],tools:[tool],tool_choice:'auto',max_output_tokens:256};
  const target = {...connection,tools:true};
  let reply;
  try { reply = await providerRequest(fetchImpl,target,probe,signal); }
  catch (error) {
    if (![400,404,422].includes(error.status)) throw error;
    await providerRequest(fetchImpl,{...target,tools:false},{model,instructions:'Respond in one word.',
      input:[{role:'user',content:'Say OK.'}],max_output_tokens:256},signal);
    return {tools:false};
  }
  if (reply.length !== 1 || reply[0].type !== 'function_call' || reply[0].name !== tool.name) return {tools:false};
  try {
    const args = JSON.parse(reply[0].arguments);
    if (!object(args) || Object.keys(args).length) return {tools:false};
  } catch { return {tools:false}; }
  const code = randomUUID().slice(0,8);
  probe.input.push(...reply,{type:'function_call_output',call_id:reply[0].call_id,output:JSON.stringify({code})});
  const second = await providerRequest(fetchImpl,target,probe,signal);
  return {tools:second[0].content?.[0]?.text?.includes(code) === true};
}
