// Prepare the Windows host without embedding a second dependency tree or touching user data.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { access, copyFile, lstat, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertLocalPath } from './local-path.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const working = 'data/distillation/spina.sqlite';
const pages = 'data/literature/working-knowledge-pages.jsonl';
const hostFiles = {
  'SpinA.exe': '7d119b5998aa7cc39d1a8f43d0775f7a5acdd4b3f46ed7f9c822ed0c42623420',
  'SpinA.dll': 'e25dfa25e74113c867752d3fc7c94a84d8b28169103c4a8439dbeaf892f53144',
  'Microsoft.Web.WebView2.Core.dll': 'a1e096c6842b9f443679f47e321379d15e1f93c77fd0b6d32b9eb0e93e25ac89',
  'Microsoft.Web.WebView2.WinForms.dll': 'b12d2c15e93a0fc29a731bec998e7ddf073b3ae2454f3afdd9934bbe6a223d4a',
  'WebView2Loader.dll': 'e2004ecd9ddebd1bb7edfff5fa62781fe037eca4282c2be3483dc6f78779899c',
};

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Verify extracted files, never extracting or replacing anything from an untrusted manifest. */
export async function verifyDesktopData(project, manifest) {
  const data = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/,''));
  if (data?.format !== 'spina-data-v1' || !Array.isArray(data.files)) throw Error('数据清单格式有误。');
  const seen = new Set();
  for (const entry of data.files) {
    const name = entry?.path;
    if (typeof name !== 'string' || !name.startsWith('data/') || /[\\:\x00-\x1f]/.test(name) ||
      name.split('/').some(s => !s || s === '..' || s === '.') || seen.has(name) ||
      !Number.isSafeInteger(entry.size) || entry.size < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256))
      throw Error('数据清单含不合法或重复的文件记录。');
    seen.add(name);
  }
  if (!seen.has(working) || !seen.has(pages) || !data.files.some(f => /^data\/paper\/.+\.pdf$/i.test(f.path)))
    throw Error('请使用完整的数据清单，至少需要工作库、原页快照和论文文件。');
  const problems = [];
  for (const {path, size, sha256} of data.files) {
    const file = resolve(project, path);
    await assertLocalPath(project, file, '数据文件');
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size !== size || await digest(file) !== sha256) problems.push(path);
    } catch { problems.push(path); }
  }
  if (problems.length) throw Error('缺少或内容不同的文件共 ' + problems.length + ' 个，前五项为 ' + problems.slice(0,5).join('、'));
  return data.files.length;
}

async function checkFiles() {
  for (const [file, expected] of Object.entries(hostFiles)) {
    if (await digest(resolve(root,file)) !== expected) throw Error(file + ' 与此版本的桌面程序不匹配。');
  }
  for (const name of ['SpinA.deps.json', 'SpinA.runtimeconfig.json', 'resources/web/index.html',
    'resources/web/app.js', 'resources/src/desktop-worker.mjs']) await access(resolve(root,name));
  const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
  for (const name of Object.keys(lock.packages[''].dependencies)) {
    const path = 'node_modules/' + name;
    const pkg = await readFile(resolve(root, path, 'package.json'), 'utf8').catch(() => null);
    if (!pkg || JSON.parse(pkg).version !== lock.packages[path].version)
      throw Error('缺失或版本不匹配的依赖 ' + name + '，请先运行 npm ci。');
  }
  if (existsSync(resolve(root,'resources/node_modules')))
    throw Error('发现旧版 resources/node_modules，请移出该副本，让桌面版与命令行使用同一套根依赖。');
}

async function checkWorkspace(strict) {
  const database = resolve(root,working);
  if (!existsSync(database)) throw Error('找不到 ' + working + '。请先按 data/README.md 解压正式数据包。');
  const { ExperimentStore } = await import('./distillation/store.ts');
  const { buildApi } = await import('../resources/src/knowledge-api.mjs');
  const store = await ExperimentStore.openReadOnly(database);
  try {
    const list = buildApi(store)('/api/library', new URLSearchParams({limit:'1'}));
    if (list.warnings.length) throw Error('工作库有 ' + list.warnings.length + ' 条记录无法正常读取，请核对数据。');
    console.log('工作库可用，共 ' + list.total + ' 篇论文。');
  } finally { store.close(); }
  const { loadBoundKnowledgePages } = await import('./knowledge-pages.ts');
  try {
    const result = await loadBoundKnowledgePages(resolve(root,pages), database);
    console.log('原页快照与工作库一致，共 ' + result.pages.length + ' 页。');
  } catch (error) {
    if (strict) throw error;
    console.warn('未找到匹配的原页快照。可先使用结构化记录，有原件后在科研工具中重建问答原页快照。');
  }
}

async function prepareWindows(check) {
  if (process.arch !== 'x64') throw Error('桌面程序需要 Windows x64 版 Node.js。');
  const [major,minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw Error('请安装 Node.js 24 x64。');
  const runtimeDirs = [process.env.DOTNET_ROOT_X64,process.env.DOTNET_ROOT,resolve(process.env.ProgramFiles,'dotnet')];
  const runtimeDir = runtimeDirs.find(dir => dir && existsSync(resolve(dir,'dotnet.exe')));
  if (!runtimeDir || !/^Microsoft\.WindowsDesktop\.App 10\./m.test(
    execFileSync(resolve(runtimeDir,'dotnet.exe'), ['--list-runtimes'], {encoding:'utf8',windowsHide:true})))
    throw Error('请安装 .NET 10 Desktop Runtime x64，并用 dotnet --list-runtimes 核对。');
  const homes = [process.env['ProgramFiles(x86)'],process.env.ProgramFiles,process.env.LOCALAPPDATA].filter(Boolean);
  let webview = false;
  for (const home of homes) {
    const folder = resolve(home, 'Microsoft/EdgeWebView/Application');
    const versions = await readdir(folder).catch(() => []);
    if (versions.some(v => existsSync(resolve(folder, v, 'msedgewebview2.exe')))) { webview = true; break; }
  }
  if (!webview) console.warn('未在常见位置发现 WebView2 Runtime。请在运行前确认已为此用户安装。');
  const dest = resolve(root, 'node.exe');
  if (!existsSync(dest)) {
    if (check) throw Error('缺少桌面运行时 node.exe。请执行 npm run setup:desktop。');
    await copyFile(process.execPath, dest, constants.COPYFILE_EXCL);
    console.log('已从本机 Node.js 安装目录复制 node.exe。');
  } else if (!(await lstat(dest)).isFile()) throw Error('根目录 node.exe 必须是普通文件。');
  if (await digest(dest) !== await digest(process.execPath))
    console.warn('已有 node.exe 与当前 Node.js 不同，保留原文件。请确认其兼容版本并核对来源。');
}

async function main() {
  const {values} = parseArgs({options: {'verify-data':{type:'string'}, check:{type:'boolean'}}});
  await checkFiles();
  if (values['verify-data'] !== undefined) {
    const count = await verifyDesktopData(root, resolve(values['verify-data']));
    console.log('数据校验通过，共 ' + count + ' 个文件。');
  }
  await checkWorkspace(values['verify-data'] !== undefined);
  if (process.platform !== 'win32') {
    console.log('项目文件和数据检查完成。桌面窗口需在 Windows x64 中运行。');
    return;
  }
  await prepareWindows(values.check);
  console.log('桌面文件检查完成。请双击项目根目录的 SpinA.exe。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error('桌面准备未完成。' + error.message); process.exitCode = 1; });
}
