import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';

// The browser receives a PKCE challenge only. Do not inherit any project API
// keys, proxies with passwords, or other application secrets in the launcher.
function systemBrowser(url, signal) {
  return new Promise((accept, reject) => {
    const failed = () => reject(new Error('无法打开系统浏览器。'));
    if (process.platform !== 'win32' || !process.env.SystemRoot || signal.aborted) return failed();
    const exe = resolve(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|SystemDrive|windir|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|ProgramFiles|ProgramData)$/i.test(key)));
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$url = [Console]::In.ReadToEnd()',
      '$info = New-Object System.Diagnostics.ProcessStartInfo',
      '$info.FileName = $url',
      '$info.UseShellExecute = $true',
      '[void][System.Diagnostics.Process]::Start($info)',
    ].join('\n');
    const child = execFile(exe, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
      {env, signal, windowsHide:true, timeout:15000},
      error => error ? failed() : accept());
    child.stdin?.on('error', failed);
    child.stdin?.end(url);
  });
}

// Never echo the callback URL, code, provider body or credentials in the page.
function respond(res, status) {
  const ok = status === 200;
  res.writeHead(status, {
    'Content-Type':'text/html; charset=utf-8',
    'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff', 'Connection':'close',
    'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  });
  res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>SpinA · OpenRouter</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;' +
    'background:radial-gradient(ellipse at 30% 20%,#ddf3ff,transparent 60%),#f5f9ff;color:#162035;' +
    'font:16px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif}main{padding:2rem}strong{color:#155fbb}' +
    'h1{font-size:1.6rem}p{color:#56667c}@media(prefers-color-scheme:dark){body{background:#10141d;color:#eff4ff}' +
    'strong{color:#87befd}p{color:#b0bdd2}}</style><main><strong>SpinA · OpenRouter</strong><h1>' +
    (ok ? '已收到授权' : '本次授权未完成') + '</h1><p>' +
    (ok ? '请返回 SpinA 查看连接状态。' : '请返回 SpinA 重新发起连接。') +
    '可以关闭此页面。</p></main></html>');
}

async function exchange(fetchImpl, code, verifier, signal) {
  const response = await fetchImpl('https://openrouter.ai/api/v1/auth/keys', {
    method:'POST', redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
    headers:{'Content-Type':'application/json', Accept:'application/json'},
    body:JSON.stringify({code, code_verifier:verifier, code_challenge_method:'S256'}),
  });
  if (!response.ok) throw new Error();
  const {key} = await response.json();
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error();
  return key;
}

// Unlike a login with refresh tokens, OpenRouter returns a key belonging to the
// authorizing user. Only the caller's encrypted vault should persist that key.
export async function loginOpenRouter({
  signal, onStatus, fetchImpl = globalThis.fetch, openBrowser = systemBrowser, timeoutMs = 300000,
} = {}) {
  const cancelled = '已取消 OpenRouter 授权。';
  if (signal?.aborted) throw new Error(cancelled);
  const done = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const lifetime = AbortSignal.any([timeout, done.signal, ...(signal ? [signal] : [])]);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  // OpenRouter does not echo OAuth state. Bind the return to this single
  // transaction with an unguessable path, as in Pi's loopback flow.
  const path = '/oauth/openrouter/' + randomBytes(24).toString('base64url');
  const result = Promise.withResolvers();
  const abort = () => result.reject(new Error());
  let host, claimed = false;
  let failure = '无法启动 OpenRouter 本机授权回调，请重试。';
  const server = createServer({headersTimeout:10000,requestTimeout:15000}, async (req,res) => {
    if (!host || req.method !== 'GET' || req.headers.host !== host ||
        req.url.split('?',1)[0] !== path || claimed || lifetime.aborted) return respond(res,404);
    const params = new URLSearchParams(req.url.slice(path.length));
    if (params.has('error')) {
      claimed = true;
      failure = 'OpenRouter 未授予访问权限。';
      respond(res,400);
      result.reject(new Error());
      return;
    }
    const [code, extra] = params.getAll('code');
    if (extra !== undefined || !code || !/^[\x21-\x7e]{1,4096}$/.test(code)) return respond(res,400);
    claimed = true;
    failure = 'OpenRouter 授权兑换失败，请检查网络或重新授权。';
    try {
      onStatus?.('正在确认 OpenRouter 授权…');
      const key = await exchange(fetchImpl, code, verifier, lifetime);
      lifetime.throwIfAborted();
      respond(res,200);
      result.resolve(key);
    } catch {
      if (!res.headersSent) respond(res,400);
      result.reject(new Error());
    }
  });
  server.maxConnections = 12;
  try {
    server.listen({host:'127.0.0.1', port:0, exclusive:true});
    await once(server, 'listening');
    lifetime.throwIfAborted();
    server.on('error', () => result.reject(new Error()));
    lifetime.addEventListener('abort',abort,{once:true});
    host = '127.0.0.1:' + server.address().port;
    const login = new URL('https://openrouter.ai/auth');
    login.search = new URLSearchParams({
      callback_url:'http://' + host + path, code_challenge:challenge, code_challenge_method:'S256',
      key_label:'SpinA',
    }).toString();
    failure = '无法打开浏览器，请检查 Windows 默认浏览器设置。';
    onStatus?.('请在系统浏览器中完成 OpenRouter 授权。');
    Promise.resolve().then(() => openBrowser(login.href,lifetime)).catch(() => {
      if (!claimed) result.reject(new Error());
    });
    return await result.promise;
  } catch {
    if (signal?.aborted) throw new Error(cancelled);
    if (timeout.aborted) throw new Error('OpenRouter 授权已超时，请重试。');
    throw new Error(failure);
  } finally {
    lifetime.removeEventListener('abort',abort);
    done.abort();
    server.close();
    // Let the final browser response flush, but never leave idle sockets or
    // incomplete requests alive after the user cancels a login.
    setTimeout(() => server.closeAllConnections(), 500).unref();
  }
}
