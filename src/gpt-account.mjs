import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgentDir, ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent';
import { profileMarker, profileParent, selectedGptProfile } from './gpt-profile.mjs';
import { replaceFile } from './batch-io.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const provider = 'openai-codex';

/** Only identity metadata comes from Codex. Pi requests its own OAuth grant. */
function currentCodexEmail() {
  return new Promise((done, reject) => {
    const child = spawn(process.platform === 'win32' ? 'codex.exe' : 'codex',
      ['app-server','--listen','stdio://'], {stdio:['pipe','pipe','ignore'],windowsHide:true});
    const lines = createInterface({input:child.stdout});
    const finish = (error,email) => {
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if (error) reject(error); else done(email);
    };
    const timer = setTimeout(() => finish(Error('读取 Codex 登录身份超时')),15000);
    const send = msg => child.stdin.write(JSON.stringify(msg)+'\n');
    child.once('error', () => finish(Error('无法启动本机 Codex CLI，请检查安装与 PATH')));
    child.once('exit', () => { clearTimeout(timer); reject(Error('Codex 未返回当前账号')); });
    child.stdin.on('error', () => reject(Error('Codex 账号接口已关闭')));
    lines.on('line', line => {
      let reply;
      try { reply=JSON.parse(line); } catch { return; }
      if (reply.id===1 && !reply.error) {
        send({method:'initialized'});
        send({id:2,method:'account/read',params:{refreshToken:false}});
      } else if (reply.id===2) {
        const account=reply.result?.account;
        if (account?.type==='chatgpt' && typeof account.email==='string' && account.email.trim())
          finish(null,account.email.trim().toLowerCase());
        else finish(Error('本机 Codex 当前没有可识别的 ChatGPT 登录'));
      }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'spina_account_status',version:'1'},capabilities:{}}});
  });
}

export function oauthEmail(credential) {
  if (credential?.type!=='oauth' || typeof credential.access!=='string') return null;
  try {
    const claims=JSON.parse(Buffer.from(credential.access.split('.')[1],'base64url').toString('utf8'));
    const email=claims['https://api.openai.com/profile']?.email ?? claims.email;
    return typeof email==='string' && email.trim() ? email.trim().toLowerCase() : null;
  } catch { return null; }
}

function readActive() {
  const profile=selectedGptProfile(root);
  return {projectProfile:Boolean(profile), credential:readStoredCredential(provider,join(profile ?? getAgentDir(),'auth.json'))};
}

async function login(target, device) {
  const parent=profileParent();
  await mkdir(parent,{recursive:true,mode:0o700});
  const profile=await mkdtemp(join(parent,'spina-'));
  const authPath=join(profile,'auth.json');
  let activated=false;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),15*60*1000);
  const cancel=()=>controller.abort();
  process.once('SIGINT',cancel);
  try {
    const runtime=await ModelRuntime.create({authPath,modelsPath:null,allowModelNetwork:false});
    const credential=await runtime.login(provider,'oauth',{
      signal:controller.signal,
      prompt: async prompt => {
        if (prompt.type==='select') return device ? 'device_code' : 'browser';
        if (prompt.type==='manual_code') {
          // PKCE uses the local callback. Do not ask users to paste tokens or redirect URLs in chat.
          const signal=prompt.signal ? AbortSignal.any([prompt.signal,controller.signal]) : controller.signal;
          return new Promise((_,reject)=>{
            if (signal.aborted) reject(Error('授权等待已结束'));
            else signal.addEventListener('abort',()=>reject(Error('授权等待已结束')),{once:true});
          });
        }
        throw Error('不支持的 OAuth 交互');
      },
      notify:event=>{
        if (event.type==='auth_url') {
          console.log('请使用当前 Codex 所登录的 ChatGPT 账号，在浏览器打开以下 OpenAI 授权页：');
          console.log(event.url);
        } else if (event.type==='device_code') {
          console.log('请在 OpenAI 验证页输入这次登录的设备码：');
          console.log(event.verificationUri, event.userCode);
        }
      },
    },{agentName:'SpinA'});
    if (oauthEmail(credential)!==target || await currentCodexEmail()!==target)
      throw Error('授权账号与当前 Codex 账号不匹配，重新运行登录并选择相同账号。');
    await mkdir(join(root,'.runtime'),{recursive:true});
    await replaceFile(profileMarker(root),JSON.stringify({profile:basename(profile)})+'\n');
    activated=true;
    console.log('已切换 SpinA 的 GPT OAuth，登录邮箱与当前 Codex 一致。请重新启动已有的 SpinA 会话。');
  } finally {
    process.removeListener('SIGINT',cancel);
    clearTimeout(timer);
    if (!activated) {
      await unlink(authPath).catch(e=>{if(e.code!=='ENOENT') throw e;});
      await rmdir(profile).catch(e=>{if(!['ENOENT','ENOTEMPTY'].includes(e.code)) throw e;});
    }
  }
}

async function main() {
  const [command='status',...flags]=process.argv.slice(2);
  if (!['login','status'].includes(command) || flags.some(f=>f!=='--device') || (flags.length && command!=='login'))
    throw Error('用法：npm run auth:gpt -- status 或 npm run auth:gpt -- login [--device]');
  const account=await currentCodexEmail();
  const {projectProfile,credential}=readActive();
  const matches=oauthEmail(credential)===account;
  if (command==='status') {
    console.log(JSON.stringify({provider,scope:projectProfile?'spina':'pi',same_login_email:matches,
      access_expired:credential?.type==='oauth' ? credential.expires<=Date.now() : null}));
    if (!matches) process.exitCode=1;
    return;
  }
  if (matches && credential.expires>Date.now()) { console.log('SpinA 已使用当前 Codex 登录账号。'); return; }
  await login(account,flags.includes('--device'));
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(err=>{
    // Provider errors can contain response bodies. Only display our own actionable identity/CLI messages.
    console.error(/^(授权账号|用法：|读取 Codex|Codex |本机 Codex|无法启动本机)/.test(err?.message ?? '') ?
      err.message : 'SpinA 授权未完成。可重新运行 login；如果本机回调未完成，可以采用 login --device。');
    process.exitCode=1;
  });
}
