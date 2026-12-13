import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gptRuntimePaths, profileMarker, profileParent, selectedGptProfile } from '../src/gpt-profile.mjs';
import { oauthEmail } from '../src/gpt-account.mjs';

test('only a valid project pointer selects the same Pi profile for the CLI and model runtimes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'spina-gpt-profile-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  assert.equal(selectedGptProfile(root),undefined);
  assert.deepEqual(gptRuntimePaths(root),{});
  await mkdir(join(root,'.runtime'));
  await writeFile(profileMarker(root),JSON.stringify({profile:'spina-ab12CD'}));
  const dir=join(profileParent(),'spina-ab12CD');
  assert.equal(selectedGptProfile(root),dir);
  assert.deepEqual(gptRuntimePaths(root),{authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json')});
  await writeFile(profileMarker(root),JSON.stringify({profile:'../unrelated'}));
  assert.throws(()=>selectedGptProfile(root),/账号配置无效/);
});
test('OAuth identity matches by login email and rejects credentials without an email',()=>{
  const payload=Buffer.from(JSON.stringify({'https://api.openai.com/profile':{email:'Current@Example.org'}})).toString('base64url');
  assert.equal(oauthEmail({type:'oauth',access:'h.'+payload+'.s'}),'current@example.org');
  assert.equal(oauthEmail({type:'oauth',access:'invalid'}),null);
  assert.equal(oauthEmail({type:'api_key'}),null);
});
