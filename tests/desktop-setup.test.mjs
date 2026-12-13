import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyDesktopData } from '../src/setup-desktop.mjs';

async function fixture(t) {
  const project = await mkdtemp(join(tmpdir(), 'spina-release-test-'));
  t.after(() => rm(project, {recursive:true,force:true,maxRetries:3}));
  const manifest = join(project, 'manifest.json');
  const files = [];
  for (const path of ['data/distillation/spina.sqlite', 'data/literature/working-knowledge-pages.jsonl', 'data/paper/正文.pdf']) {
    const bytes = Buffer.from('test only ' + path);
    await mkdir(dirname(join(project,path)), {recursive:true});
    await writeFile(join(project,path), bytes);
    files.push({path, size:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  const verify = async (entries=files) => {
    await writeFile(manifest, JSON.stringify({format:'spina-data-v1',files:entries}));
    return verifyDesktopData(project,manifest);
  };
  return {project,files,verify};
}

test('desktop setup verifies the release byte for byte and never replaces changed work data', async t => {
  const {project,files,verify} = await fixture(t);
  assert.equal(await verify(),3);
  const target = join(project,files[0].path);
  const changed = Buffer.alloc(files[0].size,1);
  await writeFile(target,changed);
  await assert.rejects(verify(), /data\/distillation\/spina\.sqlite/);
  assert.deepEqual(await readFile(target), changed);
  await rm(join(project,files[2].path));
  await assert.rejects(verify(), /2 个/);
});

test('desktop setup rejects incomplete, duplicate, or non-project release paths', async t => {
  const {files,verify} = await fixture(t);
  await assert.rejects(verify(files.slice(0,2)),/完整的数据清单/);
  for (const path of ['data/../.env','data/./x','data/a\\b','data/name:stream','/data/unsafe',files[0].path])
    await assert.rejects(verify([...files,{...files[0],path}]), /不合法或重复/);
});
