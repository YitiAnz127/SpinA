import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDesktopVault } from '../resources/src/desktop-vault.mjs';

async function temporaryVault(t) {
  const root = await mkdtemp(join(tmpdir(), 'spina-dpapi-'));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:3}));
  return {root, file:join(root, 'providers.v1.dpapi'), vault:createDesktopVault(root)};
}

test('malformed provider state is never silently replaced with fresh defaults', async t => {
  const {file,vault} = await temporaryVault(t);
  assert.equal(await vault.read(), null);
  await writeFile(file, 'not-a-vault');
  await assert.rejects(vault.read(), /损坏/);
  await assert.rejects(vault.write({connections: []}), /损坏/);
  assert.equal(await readFile(file, 'utf8'), 'not-a-vault');
});

test('Windows DPAPI round trip encrypts all settings and rejects changed ciphertext',
  { skip:process.platform !== 'win32', timeout:120000 }, async t => {
  const {root, file, vault} = await temporaryVault(t);
  const settings = {connections: [{name:'测试-provider-一', apiKey:'local-only-dpapi-test-value', address:'https://api.example.invalid/v1'}]};
  assert.equal(await vault.read(), null);
  await vault.write(settings);
  assert.deepEqual(await readdir(root), ['providers.v1.dpapi']);
  const first = await readFile(file);
  for (const value of Object.values(settings.connections[0])) assert.equal(first.includes(value), false);
  const second = createDesktopVault(root);
  assert.deepEqual(await second.read(),settings);
  // Exceed the normal pipe buffer so reading only one chunk cannot pass.
  const large = {...settings,blob:'汉'.repeat(65536)};
  await vault.write(large);
  assert.deepEqual(await vault.read(),large);
  await Promise.all([vault.write({connections: []}), vault.write(settings)]);
  assert.deepEqual(await vault.read(),settings);
  assert.equal(first.equals(await readFile(file)),false);
  await assert.rejects(second.write({connections:[]}), /其他窗口/);
  const broken = await readFile(file);
  broken[broken.length-1] ^= 0xff;
  await writeFile(file,broken);
  const reopened = createDesktopVault(root);
  await assert.rejects(reopened.read(),/未覆盖/);
  await assert.rejects(reopened.write(settings),/未覆盖/);
  assert.deepEqual(await readFile(file), broken);
});
