import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { checkedExtraction, batchModelKey, loadBatchDraft, sameSourceVersions } from '../src/batch-cache.ts';
import { sourceVersion } from '../src/distillation/source-version.ts';

const versions = [{ path: 'data/paper/body.pdf', size: 12, mtime_ms: 1234, sha256: 'a'.repeat(64) }];
const saved = () => ({ metadata: { provider: 'deepseek', stop_reason: 'stop', model: 'deepseek-flash', reasoning: 'high' }, output: '{"samples":[]}' });

async function isolated(t) {
  const base=resolve('.runtime/tests'); await mkdir(base,{recursive:true});
  const directory=await mkdtemp(join(base,'batch-draft-'));
  t.after(async()=>{
    const rel=relative(base,directory); assert.ok(!isAbsolute(rel) && rel.startsWith('batch-draft-'));
    await rm(directory,{recursive:true,force:true});
  });
  return directory;
}

test('named and new-catalog queues verify their own draft, with a bound global fallback only when their draft is absent', async t => {
  const root=await isolated(t), id='NEW-0001', job=join(root,'jobs/new-500'); await mkdir(job,{recursive:true});
  const last=id+'-distill-last.json', calls=id+'-calls.json';
  const put=(folder,name,value)=>writeFile(join(folder,name),JSON.stringify(value));
  const local={...saved(),output:'local extraction'}, global={...saved(),output:'different global extraction'};
  await put(root,last,{...global,source_versions:versions});
  assert.equal((await loadBatchDraft(job,root,id,versions)).path,join(root,last));
  await put(job,last,{...local,source_versions:versions});
  const chosen=await loadBatchDraft(job,root,id,versions);
  assert.equal(chosen.path,join(job,last)); assert.equal(chosen.draft.output,local.output);
  // A stale local document does not quietly switch to a different job's valid output.
  await put(job,last,{...local,source_versions:[{...versions[0],sha256:'c'.repeat(64)}]});
  await assert.rejects(loadBatchDraft(job,root,id,versions),/来源已改变/);
  await put(job,last,local);
  await put(root,calls,{source_versions:versions,requests:[{stage:'distill',...local}]});
  await assert.rejects(loadBatchDraft(job,root,id,versions),/来源版本/);
  await put(job,calls,{source_versions:versions,requests:[{stage:'distill',...local}]});
  assert.equal((await loadBatchDraft(job,root,id,versions)).draft.output,local.output);
});

test('restored PDF bytes retain a valid draft after a timestamp change, while source identity and order still matter', async t => {
  const root=await isolated(t), pdf=join(root,'paper.pdf');
  await writeFile(pdf,'stable fixture bytes');
  const before=await sourceVersion(root,pdf);
  await utimes(pdf,new Date('2001-01-01T00:00:00Z'),new Date('2001-01-01T00:00:00Z'));
  const after=await sourceVersion(root,pdf);
  assert.notEqual(after.mtime_ms,before.mtime_ms);
  assert.equal(checkedExtraction({...saved(),source_versions:[before]},null,[after]).output,saved().output);
  const alternate={...after,path:'SI.pdf'};
  assert.equal(sameSourceVersions([before,alternate],[alternate,after]),false);
  assert.equal(sameSourceVersions([before],[alternate]),false);
});

test('a saved draft without a source binding is rejected even when the call cache is absent or empty', () => {
  assert.throws(() => checkedExtraction(saved(), null, versions), /来源/);
  assert.throws(() => checkedExtraction(saved(), { source_versions: versions, requests: [] }, versions), /来源/);
});

test('draft reuse requires an explicit binding or the exact extraction output in a source-bound call cache', () => {
  const draft = saved();
  assert.equal(checkedExtraction({ ...draft, source_versions: versions }, null, versions).output, draft.output);
  const cache = { source_versions: versions, requests: [{ stage: 'distill', ...draft }] };
  assert.equal(checkedExtraction(draft, cache, versions), draft);
  assert.throws(() => checkedExtraction({ ...draft, output: '{"old":true}' }, cache, versions), /来源/);
  assert.throws(() => checkedExtraction(draft, { ...cache, requests: [{ stage: 'repair', ...draft }] }, versions), /来源/);
});

test('changed source bytes cannot reuse an old draft even if size and modification time are identical', () => {
  const changed = [{ ...versions[0], sha256: 'b'.repeat(64) }];
  assert.equal(sameSourceVersions(versions, changed), false);
  assert.throws(() => checkedExtraction({ ...saved(), source_versions: versions }, null, changed), /来源/);
  assert.equal(sameSourceVersions([{ ...versions[0], sha256: undefined }], versions), false);
});

test('repair cache keys follow the actual repair effort independently of extraction effort', () => {
  const config = { model: 'deepseek-flash', effort: 'high', repairEffort: 'max' };
  assert.equal(batchModelKey('distill', 'verifier', config), 'deepseek/deepseek-flash:high');
  assert.equal(batchModelKey('repair', 'verifier', config), 'deepseek/deepseek-flash:max');
  assert.notEqual(batchModelKey('repair', 'verifier', config), batchModelKey('repair', 'verifier', { ...config, repairEffort: 'high' }));
  assert.equal(batchModelKey('verify', 'verifier', config), 'verifier');
});
