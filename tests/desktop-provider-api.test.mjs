import assert from 'node:assert/strict';
import test from 'node:test';
import { listModels,providerRequest,testModel } from '../resources/src/desktop-provider-api.mjs';

const key = 'private-demo-key';
const connection = (provider='custom') => ({provider,baseUrl:'https://fixture.invalid/v1/',apiKey:key,tools:true});
const tool = {type:'function', name:'read_sample', description:'Read the sample.', parameters:{type:'object',
  properties:{id:{type:'string'}}, required:['id'], additionalProperties:false}};
const body = () => ({model:'example',instructions:'Verify the source.',input:[{role:'user',content:'Read S1.'}],
  tools:[tool],tool_choice:'auto'});
const textResponse = content => ({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]});
const call = (id = 'id',name = 'read_sample',args = '{"id":"S1"}') =>
  ({type:'function',id,function:{name,arguments:args}});
const toolResponse = (tool_calls,extra={}) => ({choices:[{finish_reason:'tool_calls',
  message:{role:'assistant',content:null,tool_calls,...extra}}]});
const makeFixture = (...replies) => {
  const requests = [];
  const fetchImpl = async (url,init) => {
    const request = {url,...init,body:init.body ? JSON.parse(init.body) : null};
    requests.push(request);
    const reply = replies.shift();
    if (!reply) throw Error('Unexpected request');
    if (typeof reply === 'function') return reply(request);
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return {requests,fetchImpl};
};
const continueTurn = (input,items) => input.push(...items,...items.map(c => ({
  type:'function_call_output',call_id:c.call_id,output:JSON.stringify({verified:true})})));

test('chat compatibility preserves reasoning and parallel function order only in the original turn', async () => {
  for (const provider of ['deepseek','qwen','kimi','glm','openrouter','custom']) {
    const reasoning = provider === 'openrouter' ? {reasoning_details:[{type:'reasoning.encrypted',data:'hidden'}]} :
      {reasoning_content:'hidden'};
    const first = toolResponse([call('a'),call('b')],reasoning);
    const {requests,fetchImpl} = makeFixture(first,textResponse('Result'));
    const c = connection(provider);
    const payload = body();
    const items = await providerRequest(fetchImpl,c,payload);
    assert.equal(items.length,2);
    assert.doesNotMatch(JSON.stringify(items),/hidden/);
    assert.deepEqual(items[0],{type:'function_call',name:'read_sample',arguments:'{"id":"S1"}',call_id:'a'});
    continueTurn(payload.input,items);
    const reply = await providerRequest(fetchImpl,c,payload);
    assert.equal(reply[0].content[0].text,'Result');
    const {headers,body:data,url,redirect} = requests[1];
    assert.equal(url,'https://fixture.invalid/v1/chat/completions');
    assert.equal(redirect,'error');
    assert.equal(headers.Authorization,'Bearer '+key);
    assert.deepEqual(data.messages.map(m=>m.role),['system','user','assistant','tool','tool']);
    assert.deepEqual(data.messages[2],first.choices[0].message);
    assert.deepEqual(data.messages.slice(3).map(m=>m.tool_call_id),['a','b']);
    assert.equal(data.tools[0].function.name,'read_sample');
    await assert.rejects(providerRequest(fetchImpl,c,{...payload,model:'different'}),/不完整/);
    await assert.rejects(providerRequest(fetchImpl,{...c,baseUrl:'https://different.invalid/v1'},payload),/不完整/);
    assert.equal(requests.length,2);
  }
});

test('Claude Messages replays complete signed thinking blocks and groups tool results', async () => {
  const content = [{type:'thinking',thinking:'hidden',signature:'signature'},
    ...['a','b'].map(id=>({type:'tool_use',id,name:'read_sample',input:{id:'S1'}}))];
  const {requests,fetchImpl} = makeFixture({content,stop_reason:'tool_use'},
    {stop_reason:'end_turn',content:[{type:'thinking',thinking:'hidden'},{type:'text',text:'Result'}]});
  const payload = body();
  const c = connection('anthropic');
  const output = await providerRequest(fetchImpl,c,payload);
  assert.doesNotMatch(JSON.stringify(output),/hidden|signature/);
  continueTurn(payload.input,output);
  const result = await providerRequest(fetchImpl,c,payload);
  assert.equal(result[0].content[0].text,'Result');
  const {url,body:data,headers} = requests[1];
  assert.equal(url,'https://fixture.invalid/v1/messages');
  assert.equal(headers['x-api-key'],key);
  assert.ok(headers['anthropic-version']);
  assert.equal(headers.Authorization,undefined);
  assert.deepEqual(data.tools[0].input_schema,tool.parameters);
  assert.deepEqual(data.messages[1].content,content);
  assert.deepEqual(data.messages[2].content.map(m=>m.tool_use_id),['a','b']);
});

test('Gemini restores thoughtSignature and names, and does not invent API-side function IDs', async () => {
  const parts = [{thought:true,text:'hidden'}, {thoughtSignature:'signature',functionCall:{name:'read_sample',args:{id:'S1'}}},
    {functionCall:{name:'read_sample',id:'google_id',args:{id:'S2'}}}];
  const resp = parts => ({candidates:[{finishReason:'STOP',content:{role:'model',parts}}]});
  const {requests,fetchImpl} = makeFixture(resp(parts),resp([{thought:true,text:'hidden'},{text:'Result'}]));
  const payload = {...body(),tool_choice:'required'};
  const c = connection('gemini');
  const output = await providerRequest(fetchImpl,c,payload);
  assert.doesNotMatch(JSON.stringify(output),/hidden|signature/);
  assert.ok(output[0].call_id);
  continueTurn(payload.input,output);
  const result = await providerRequest(fetchImpl,c,payload);
  assert.equal(result[0].content[0].text,'Result');
  const {url,body:data,headers} = requests[1];
  assert.equal(url,'https://fixture.invalid/v1/models/example:generateContent');
  assert.equal(headers['x-goog-api-key'],key);
  assert.deepEqual(data.contents[1].parts,parts);
  const results = data.contents[2].parts.map(p=>p.functionResponse);
  assert.equal('id' in results[0],false);
  assert.equal(results[1].id,'google_id');
  assert.deepEqual(results.map(r=>r.name),['read_sample','read_sample']);
  assert.equal(data.toolConfig.functionCallingConfig.mode,'ANY');
  assert.deepEqual(data.tools[0].functionDeclarations[0].parametersJsonSchema,tool.parameters);
  await assert.rejects(providerRequest(fetchImpl,c,{...body(),model:'../../models/new'}),/无效/);
});

test('catalog reads account-limited IDs, follows native cursors and removes invalid and nontext entries', async () => {
  const {requests,fetchImpl} = makeFixture(
    {data:[{id:'~anthropic/example'},{id:'~anthropic/example'},{id:'bad\nmodel'},{id:'text-embedding-3'}]},
    {models:[{name:'models/gemini',supportedGenerationMethods:['generateContent']},{name:'models/other',supportedGenerationMethods:['embedContent']}],nextPageToken:'a&b'},
    {models:[{name:'models/gemini-latest'}]},
    {data:[{id:'claude-one'}],has_more:true,last_id:'a+b'},
    {data:[{id:'claude-two'}],has_more:false});
  assert.deepEqual(await listModels(fetchImpl,connection('openrouter')),['~anthropic/example']);
  assert.equal(requests[0].url,'https://fixture.invalid/v1/models/user');
  assert.deepEqual(await listModels(fetchImpl,connection('gemini')),['gemini','gemini-latest']);
  assert.ok(requests[2].url.endsWith('/models?pageToken=a%26b'));
  assert.deepEqual(await listModels(fetchImpl,connection('anthropic')),['claude-one','claude-two']);
  assert.ok(requests[4].url.endsWith('/models?after_id=a%2Bb'));
  for (const request of requests) {
    assert.equal(request.method,'GET');
    assert.equal(request.body,null);
    assert.ok(!request.url.includes(key));
  }
});

test('connectivity check tests a complete tool round trip, failing closed for ignored or rejected calls', async () => {
  const first = toolResponse([call('ping','spina_ping','{}')]);
  const {requests,fetchImpl} = makeFixture(first,({body}) =>
    Response.json(textResponse(JSON.parse(body.messages.at(-1).content).code)),
    first,textResponse('unrelated'),textResponse('not supported'),
    new Response('mock error',{status:400}),textResponse('OK'),
    new Response('private error',{status:401}));
  assert.deepEqual(await testModel(fetchImpl,connection(),'example'),{tools:true});
  assert.deepEqual(await testModel(fetchImpl,connection(),'example'),{tools:false});
  assert.deepEqual(await testModel(fetchImpl,connection(),'example'),{tools:false});
  assert.deepEqual(await testModel(fetchImpl,connection(),'example'),{tools:false});
  assert.equal('tools' in requests.at(-1).body,false);
  await assert.rejects(testModel(fetchImpl,connection(),'example'),/401/);
  assert.equal(requests.length,8);
  assert.doesNotMatch(JSON.stringify(requests.map(r=>r.body)),/paper_id|read_sample|knowledge|private-demo-key/);
});

test('custom local endpoint may omit key, never receives tools in plain mode and never follows redirects', async () => {
  const c = {...connection(),apiKey:'',tools:false,baseUrl:'http://127.0.0.1:11434/v1'};
  const {requests,fetchImpl} = makeFixture(textResponse('Result'),toolResponse([call()]));
  assert.equal((await providerRequest(fetchImpl,c,body()))[0].content[0].text,'Result');
  assert.equal(requests[0].url,c.baseUrl+'/chat/completions');
  assert.equal(requests[0].redirect,'error');
  assert.equal(requests[0].headers.Authorization,undefined);
  assert.equal(requests[0].body.tools,undefined);
  await assert.rejects(providerRequest(fetchImpl,c,body()),/不完整/);
});

test('do not display a credential echoed by a misconfigured endpoint or accept malformed test arguments', async () => {
  const {fetchImpl} = makeFixture({data:[null,{id:key},{id:'my-model'}]},
    textResponse('bad proxy echoed '+key),toolResponse([call('test','spina_ping','not JSON')]));
  const c = connection();
  assert.deepEqual(await listModels(fetchImpl,c),['my-model']);
  const output = await providerRequest(fetchImpl,c,body());
  assert.equal(output[0].content[0].text,'bad proxy echoed [已隐藏]');
  assert.deepEqual(await testModel(fetchImpl,c,'example'),{tools:false});
});

test('explicit tool narrows the offered functions, and canceled or malformed requests cannot leak diagnostics', async () => {
  const c = connection();
  const force = {...body(),tools:[tool,{...tool,name:'other_tool'}],tool_choice:{type:'function',name:'read_sample'}};
  const {requests,fetchImpl} = makeFixture(toolResponse([call()]), toolResponse([call('x','other_tool')]),
    new Response(key,{status:401}),new Response(key),()=>{throw new Error(key);},
    {choices:[{finish_reason:'length',message:{content:'truncated'}}]},
    toolResponse([call(),call()]));
  await providerRequest(fetchImpl,c,force);
  assert.deepEqual(requests[0].body.tools.map(t=>t.function.name),['read_sample']);
  await assert.rejects(providerRequest(fetchImpl,c,force),/不完整/);
  for (const pattern of [/401/,/不完整/,/无法连接/,/上限/,/不完整/]) {
    await assert.rejects(providerRequest(fetchImpl,c,body()), err => pattern.test(err.message) && !err.message.includes(key));
  }
  await assert.rejects(providerRequest(fetchImpl,c,body(),AbortSignal.abort(Error(key))),/已停止请求/);
  await assert.rejects(providerRequest(fetchImpl,c,body(),AbortSignal.abort(new DOMException(key,'TimeoutError'))),/超时/);
  assert.equal(requests.length,7);
});
