import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import test from 'node:test';
import { loginOpenRouter } from '../resources/src/desktop-router-login.mjs';

function callback(url) {
  const auth = new URL(url);
  assert.equal(auth.origin, 'https://openrouter.ai');
  assert.equal(auth.pathname, '/auth');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.has('code_verifier'), false);
  const target = new URL(auth.searchParams.get('callback_url'));
  assert.equal(target.protocol, 'http:');
  assert.equal(target.hostname, '127.0.0.1');
  assert.ok(Number(target.port) > 0);
  assert.match(target.pathname,/^\/oauth\/openrouter\/[\w-]{32}$/);
  return {auth, target};
}

// Native loopback HTTP only. The system browser and all upstream exchanges are mocked.
function visit(url, options = {}) {
  return new Promise((resolve,reject) => {
    const req = request(url, {agent:false, timeout:2500, ...options}, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {text += chunk;});
      res.on('end', () => resolve({code:res.statusCode,text,headers:res.headers}));
    });
    req.on('error',reject);
    req.on('timeout',() => req.destroy(new Error('callback timeout')));
    req.end();
  });
}

test('OpenRouter uses one fresh loopback path, rejects stray requests and returns only the exchanged key',async () => {
  const statuses = [];
  const attempts = [];
  const loginPaths = new Set();
  const challenges = new Set();
  for (let n=0;n<2;n++) {
    const visited = Promise.withResolvers();
    let challenge;
    let callbackUrl;
    const key = await loginOpenRouter({
      timeoutMs:6000,
      onStatus:s => statuses.push(s),
      openBrowser(url) {
        const {auth,target} = callback(url);
        callbackUrl = target;
        loginPaths.add(target.pathname);
        challenge = auth.searchParams.get('code_challenge');
        challenges.add(challenge);
        const good = target.href+'?code=sample-secret-code';
        const run = async () => {
          assert.equal((await visit(new URL('/bad?code=invalid',target))).code,404);
          assert.equal((await visit(good,{headers:{Host:'unexpected.invalid'}})).code,404);
          assert.equal((await visit(good,{method:'POST'})).code,404);
          assert.equal((await visit(good+'&code=duplicate')).code,400);
          const ok = await visit(good);
          assert.equal(ok.code,200);
          assert.match(ok.headers['cache-control'],/no-store/);
          assert.equal(ok.headers['referrer-policy'],'no-referrer');
          assert.match(ok.text,/已收到授权/);
          assert.doesNotMatch(ok.text,/sample-secret|test-provider/);
        };
        run().then(visited.resolve,visited.reject);
      },
      async fetchImpl(url, opts) {
        attempts.push(url);
        assert.equal(url, 'https://openrouter.ai/api/v1/auth/keys');
        assert.equal(opts.method,'POST');
        assert.equal(opts.redirect,'error');
        const payload = JSON.parse(opts.body);
        assert.deepEqual(Object.keys(payload).sort(), ['code','code_challenge_method','code_verifier']);
        assert.equal(payload.code,'sample-secret-code');
        assert.equal(payload.code_challenge_method,'S256');
        assert.equal(createHash('sha256').update(payload.code_verifier).digest('base64url'),challenge);
        return Response.json({key:'test-provider-key'});
      },
    });
    assert.equal(key,'test-provider-key');
    await visited.promise;
    await assert.rejects(visit(callbackUrl),/ECONNREFUSED|ECONNRESET/);
  }
  assert.equal(attempts.length,2);
  assert.equal(challenges.size,2);
  assert.equal(loginPaths.size,2);
  assert.doesNotMatch(statuses.join('\n'), /sample-secret|test-provider|https?:/);
});

test('OpenRouter suppresses provider errors, callback query and malformed credentials', async () => {
  for (const kind of ['denied','rejected','invalid','browser']) {
    let visits, exchanges=0;
    const login = loginOpenRouter({
      timeoutMs:6000,
      openBrowser(url) {
        if (kind === 'browser') throw new Error('secret launch diagnostics');
        visits = visit(callback(url).target.href+(kind === 'denied' ? '?error=denied&error_description=secret':'?code=secret'));
      },
      async fetchImpl() {
        exchanges++;
        return kind === 'invalid' ? Response.json({key:'secret\nvalue'}) : Response.json({error:'secret'}, {status:401});
      },
    });
    await assert.rejects(login, err => !/secret|127\.0\.0\.1|超时/.test(err.message));
    if (visits) {
      const response = await visits;
      assert.equal(response.code,400);
      assert.doesNotMatch(response.text,/secret/);
    }
    assert.equal(exchanges, ['denied','browser'].includes(kind) ? 0 : 1);
  }
});

test('OpenRouter closes the temporary listener on cancellation or timeout and cancels in-flight exchange',async () => {
  const cancelled = new AbortController();
  cancelled.abort(new Error('sensitive'));
  await assert.rejects(loginOpenRouter({signal:cancelled.signal,openBrowser:assert.fail}),/已取消/);
  for (const kind of ['cancel', 'timeout','exchange']) {
    const ctrl = new AbortController();
    let endpoint, exchangeSignal, visitDone;
    const login = loginOpenRouter({
      signal:ctrl.signal,
      timeoutMs:kind === 'timeout' ? 100 : 5000,
      openBrowser(url) {
        endpoint = callback(url).target.href+'?code=secret';
        if (kind === 'cancel') ctrl.abort(new Error('sensitive'));
        if (kind === 'exchange') visitDone = visit(endpoint).catch(() => null);
      },
      async fetchImpl(_url,{signal}) {
        exchangeSignal = signal;
        ctrl.abort();
        signal.throwIfAborted();
      },
    });
    await assert.rejects(login,kind === 'timeout' ? /超时/ : /已取消/);
    assert.ok(endpoint);
    if (kind === 'exchange') assert.equal(exchangeSignal.aborted,true);
    await visitDone;
    await assert.rejects(visit(endpoint), /ECONNREFUSED|ECONNRESET/);
  }
});
