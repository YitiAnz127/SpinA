import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { mkdir, readFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLocalPath } from './local-path.ts';
import { replaceFile, saveJson } from './batch-io.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const configPath = resolve(root, '.runtime/pdf-tools.json');
const { values } = parseArgs({ options: { check: { type: 'boolean' } } });
const checkOnly = Boolean(values.check);
await assertLocalPath(root, configPath, 'PDF 配置');
if (!checkOnly) await mkdir(resolve(root, '.runtime'), { recursive: true });
let config = {};
try { config = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, '')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }

const candidates = [process.env.SPINA_PDF_PYTHON, config.python, 'python', 'python3'].filter(Boolean);
let python;
for (const candidate of candidates) {
  try {
    const result = await exec(candidate, ['-c', 'import sys; print(sys.executable)'], { windowsHide: true, timeout: 15000 });
    python = result.stdout.trim(); break;
  } catch { /* Try the next configured interpreter. */ }
}
if (!python) throw Error('找不到 Python；请安装 Python 或设置 SPINA_PDF_PYTHON');
const requirements = (await readFile(resolve(root, 'requirements-pdf.txt'), 'utf8')).split(/\r?\n/)
  .filter(line => line.trim() && !line.trim().startsWith('#')).map(line => {
    const match = /^([\w-]+)==([^\s#]+)\s*$/.exec(line.trim());
    if (!match) throw Error(`PDF 依赖必须固定版本：${line}`);
    return { name: match[1], expected: match[2] };
  });
const probeVersions = async () => JSON.parse((await exec(python, ['-c',
  'import pdfplumber,pypdf,pypdfium2; import importlib.metadata,json,sys; print(json.dumps({name:importlib.metadata.version(name) for name in json.loads(sys.argv[1])}))',
  JSON.stringify(requirements.map(item => item.name))], { windowsHide: true, timeout: 30000 })).stdout);
let installed;
try { installed = await probeVersions(); }
catch (error) {
  if (checkOnly) throw Error(`PDF 依赖检查失败：${error.message}`);
}
const pinned = () => requirements.every(item => installed?.[item.name] === item.expected);
if (!checkOnly && !pinned()) {
  const environment = resolve(root, '.runtime/pdf-python');
  const managedPython = resolve(environment, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  await assertLocalPath(root, environment, 'PDF 虚拟环境');
  const hasInterpreter = await access(managedPython).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  if (!hasInterpreter) await exec(python, ['-m', 'venv', environment], { windowsHide: true, timeout: 120000 });
  python = managedPython;
  await exec(python, ['-m', 'pip', 'install', '--no-cache-dir', '-r', resolve(root, 'requirements-pdf.txt')], { windowsHide: true, timeout: 600000 });
  installed = await probeVersions();
  if (!pinned()) throw Error('项目内 PDF 虚拟环境仍未达到固定依赖版本');
  if (process.env.SPINA_PDF_PYTHON && resolve(process.env.SPINA_PDF_PYTHON) !== managedPython) {
    console.warn(`SPINA_PDF_PYTHON 优先于项目配置，使用新虚拟环境时请将它更新为 ${managedPython}`);
  }
}
const versions = requirements.map(item => ({ ...item, installed: installed[item.name], matches: installed[item.name] === item.expected }));
for (const item of versions) if (!item.matches) console.warn(`PDF 依赖版本不一致：${item.name} 当前 ${item.installed}，要求 ${item.expected}`);
console.log(JSON.stringify({ python, dependencies: versions, versions_match: versions.every(item => item.matches) }, null, 2));
if (checkOnly && versions.some(item => !item.matches)) process.exitCode = 1;

if (!checkOnly) {
  const langPath = resolve(root, '.runtime/tessdata');
  await assertLocalPath(root, langPath, 'OCR 模型目录');
  await mkdir(langPath, { recursive: true });
  for (const language of ['eng', 'chi_sim']) {
    const path = resolve(langPath, `${language}.traineddata`);
    await assertLocalPath(root, path, 'OCR 识别模型');
    try { await access(path); continue; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const response = await fetch(`https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/${language}.traineddata`, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw Error(`下载 ${language} OCR 模型失败：${response.status}`);
    await replaceFile(path, Buffer.from(await response.arrayBuffer()));
  }
  config = { ...config, python, ocr_lang_path: '.runtime/tessdata', ocr_languages: config.ocr_languages ?? 'eng+chi_sim' };
  await saveJson(configPath, config);
  console.log('PDF 文字、布局、表格及英文／简体中文 OCR 已配置。');
}
