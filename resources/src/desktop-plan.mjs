import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './knowledge-api.mjs';

const base = 'https://api.openai.com/v1/';
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_.[\]-]{1,128}$/.test(value) ? value : '';

function wireInfo(response) {
  const rawType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const mime = rawType?.length <= 128 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(rawType) ? rawType : '未知';
  const requestId = safeId(response.headers.get('x-request-id'));
  return { status: response.status, mime, requestId };
}

function invalidResponse(response, reason) {
  const info = wireInfo(response);
  const error = new HttpError(502, [reason, 'HTTP ' + info.status, info.mime, info.requestId].filter(Boolean).join(' · '));
  error.provider = info;
  return error;
}

const recovery = new Map([
  ['subscription_sharing_user_not_eligible', '当前账户或工作区不支持共享 ChatGPT 套餐用量。'],
  ['subscription_sharing_usage_limit_exceeded', '本次请求达到 ChatGPT 共享用量限制。请在设置中打开「管理用量」查看。'],
  ['subscription_sharing_usage_unavailable', '暂时无法检查 ChatGPT 用量，请稍后重试。'],
  ['subscription_sharing_unsupported_capability', 'ChatGPT 套餐暂不支持本次请求中的功能。'],
  ['subscription_sharing_route_not_supported', 'ChatGPT 套餐未开放本次请求的接口。'],
  ['subscription_sharing_invalid_user', '未能验证所选 ChatGPT 账户，请检查连接和授权。'],
  ['chatpass_v2_scope_not_authorized', '当前授权缺少 ChatGPT 套餐使用权限，请在设置中检查授权。'],
  ['chatpass_v2_invalid_authorization_context', '当前 ChatGPT 授权与所选账户或工作区不匹配。'],
  ['subscription_sharing_user_unavailable', '暂时无法确认 ChatGPT 账户或工作区，请稍后重试。'],
]);

function planError(response, data, streamed = false) {
  const detail = data?.error ?? data;
  const code = safeId(detail?.code), param = safeId(detail?.param);
  const { mime, requestId } = wireInfo(response);
  const reason = recovery.get(code) ?? ({
    401: 'ChatGPT 未接受本次授权，请检查所选账户及其套餐授权。',
    403: '当前地区、工作区或权限设置限制了本次请求。',
    429: 'ChatGPT 请求达到用量或速率限制，请查看用量后再试。',
    503: 'ChatGPT 套餐服务暂时不可用，请稍后重试。',
  }[response.status] ?? 'ChatGPT 未能完成本次请求。');
  const diagnostics = [reason, 'HTTP ' + response.status, mime, code, param, requestId].filter(Boolean);
  const error = new HttpError(streamed ? 502 : response.status, diagnostics.join(' · '));
  error.provider = { status: response.status, mime, code, param, requestId,
    shape: data?.error ? 'error' : typeof data?.detail === 'string' ? 'detail' : 'other' };
  return error;
}

async function request(fetchImpl, token, endpoint, options, signal) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(base + endpoint, { ...options, signal, redirect: 'error',
        headers: { ...options.headers, Authorization: 'Bearer ' + token } });
    } catch {
      throw new Error(signal.aborted ? 'ChatGPT 请求已取消或超时。' : '无法连接 OpenAI，请检查网络后重试。');
    }
    if (response.ok) return response;
    const error = planError(response, await response.json().catch(() => null));
    // A discovery GET can be retried. Never repeat a potentially metered inference POST.
    const retryAfter = response.headers.get('retry-after');
    const wait = retryAfter === null ? 600 : Number(retryAfter) * 1000;
    if (options.method !== 'GET' || response.status !== 503 || attempt || !(wait >= 0 && wait <= 2000) ||
        (error.provider.code && !['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'].includes(error.provider.code))) throw error;
    await delay(wait, undefined, { signal });
  }
}

export async function discoverPlanModel(fetchImpl, token, signal) {
  const response = await request(fetchImpl, token, 'models', { method: 'GET', headers: { Accept: 'application/json' } }, signal);
  const catalog = await response.json().catch(() => null);
  const first = Array.isArray(catalog?.models) && catalog.models.find(model =>
    model?.visibility === 'list' && typeof model.slug === 'string' && /^[\w.:-]{1,200}$/.test(model.slug));
  if (!first) throw new HttpError(403, '此 ChatGPT 账户尚未返回可用模型，请检查所选工作区和套餐授权。');
  return first.slug;
}

const maxBody = 32 * 1024 * 1024;
const maxLine = 12 * 1024 * 1024;
const maxFrame = 12 * 1024 * 1024;

function finishedOutputItem(item) {
  if (!item || typeof item.type !== 'string' || (item.status != null && item.status !== 'completed')) return false;
  if (item.type === 'message') {
    return item.role === 'assistant' && Array.isArray(item.content) && item.content.every(part =>
      (part?.type === 'output_text' && typeof part.text === 'string') ||
      (part?.type === 'refusal' && typeof part.refusal === 'string'));
  }
  if (item.type === 'function_call')
    return typeof item.call_id === 'string' && item.call_id.length > 0 && typeof item.name === 'string' &&
      item.name.length > 0 && typeof item.arguments === 'string';
  return true;
}

// Split complete logical lines without rescanning an unfinished line on each TCP chunk.
async function* responseLines(stream, response) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0, pending = '', previousCR = false;
  for await (const bytes of stream) {
    total += bytes.length;
    if (total > maxBody) throw invalidResponse(response, 'ChatGPT 响应超过读取上限。');
    let chunk = decoder.decode(bytes, { stream: true });
    if (!chunk) continue;
    if (previousCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
    previousCR = chunk.endsWith('\r');
    let start = 0;
    for (const br of chunk.matchAll(/\r\n|[\r\n]/g)) {
      if (pending.length + br.index - start > maxLine) throw invalidResponse(response, 'ChatGPT 单行响应过长。');
      yield pending + chunk.slice(start, br.index);
      pending = '';
      start = br.index + br[0].length;
    }
    pending += chunk.slice(start);
    if (pending.length > maxLine) throw invalidResponse(response, 'ChatGPT 单行响应过长。');
  }
  decoder.decode(); // Throws if the transport ended inside a UTF-8 code point.
  if (pending) yield pending;
}

async function readPlanOutput(response, signal) {
  if (!response.body) throw invalidResponse(response, 'ChatGPT 返回了空响应。');
  const stream = Readable.fromWeb(response.body, { signal });
  const finishedItems = new Map();
  let format, eventName = '', data = '', hasData = false, json = '';
  const fail = reason => invalidResponse(response, reason);
  const interrupted = () => fail('ChatGPT 连接中断，尚未收到回答完成事件。');

  function consume(payload, name) {
    if (payload.trim() === '[DONE]') throw interrupted();
    let item;
    try { item = JSON.parse(payload); } catch { throw fail('ChatGPT 返回的数据不完整或无法解析。'); }
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw fail('ChatGPT 返回了未知的响应结构。');
    const type = item.type ?? name;
    if (type === 'response.failed' || type === 'error' || item.error || typeof item.detail === 'string' || item.status === 'failed')
      throw planError(response, item.response ?? item, true);
    if (type === 'response.incomplete' || item.status === 'incomplete') throw fail('ChatGPT 输出未完成，可缩小问题范围后重试。');
    if (type === 'response.output_item.done' && Number.isSafeInteger(item.output_index) && item.output_index >= 0 && item.item)
      finishedItems.set(item.output_index, item.item);
    const bare = format === 'json' && !type && (item.object === 'response' || item.object == null);
    if (type !== 'response.completed' && !bare) {
      if (format === 'json') throw fail('ChatGPT 返回了未知或尚未完成的响应。');
      return;
    }
    const result = item.response ?? item;
    if (result.status !== 'completed') throw fail('ChatGPT 尚未返回完整的回答。');
    if (result.error) throw planError(response, result, true);
    let output = result.output;
    if (format === 'sse' && !output?.length && finishedItems.size)
      output = [...finishedItems].sort(([a],[b]) => a-b).map(([,value]) => value);
    if (!Array.isArray(output) || !output.every(finishedOutputItem))
      throw fail('ChatGPT 的完成响应缺少有效的输出条目。');
    return output;
  }

  function flushEvent() {
    const output = hasData ? consume(data, eventName) : undefined;
    eventName = ''; data = ''; hasData = false;
    return output;
  }

  try {
    for await (let line of responseLines(stream, response)) {
      if (!format) {
        line = line.trimStart();
        if (!line) continue;
        if (line.startsWith('{')) format = 'json';
        else if (/^(?::|(?:data|event|id|retry)(?::|$))/.test(line)) format = 'sse';
        else throw fail('无法识别 ChatGPT 返回的响应格式。');
      }
      if (format === 'json') {
        if (line) json += line + '\n';
        if (json.length > maxFrame) throw fail('ChatGPT 返回的 JSON 响应过长。');
      } else if (!line) {
        const output = flushEvent();
        if (output !== undefined) return output;
      } else if (line.startsWith('data:') || line === 'data') {
        data += (hasData ? '\n' : '') + line.slice(5).replace(/^ /, '');
        hasData = true;
        if (data.length > maxFrame) throw fail('ChatGPT 返回的单个事件过长。');
      } else if (line.startsWith('event:')) eventName = line.slice(6).trim();
      // SSE comments and other fields carry no response data.
    }
    if (format === 'json') return consume(json);
    if (format === 'sse') {
      const output = flushEvent();
      if (output !== undefined) return output;
      throw interrupted();
    }
    throw fail('ChatGPT 返回了空响应。');
  } catch (error) {
    if (signal.aborted) throw new Error('ChatGPT 请求已取消或超时。');
    if (error instanceof HttpError) throw error;
    throw fail('ChatGPT 传输中断或响应编码无效。');
  } finally { stream.destroy(); }
}

export async function planResponse(fetchImpl, token, { tools, input, ...body }, signal) {
  // Direct plan routing accepts client tools in a developer additional_tools item.
  const response = await request(fetchImpl, token, 'responses', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ ...body, store: false, stream: true,
      input: [{ type: 'additional_tools', role: 'developer', tools }, ...input] }),
  }, signal);
  return readPlanOutput(response, signal);
}
