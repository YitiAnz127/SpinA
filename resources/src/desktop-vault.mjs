import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { replaceFile } from '../../src/batch-io.mjs';

const limit = 4 * 1024 * 1024;
const signature = Buffer.from('SpinA.providers.v1\0', 'ascii');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = '模型配置已损坏或不属于当前 Windows 用户，未覆盖原文件。';

// Pass raw bytes through anonymous pipes only. The static command, environment,
// diagnostics and temporary files must never contain the provider credentials.
function crypt(bytes, protect) {
  return new Promise((accept, reject) => {
    const failed = () => reject(new Error(protect ? 'Windows 无法加密模型配置，未保存更改。' : invalid));
    if (process.platform !== 'win32' || !process.env.SystemRoot) return failed();
    const exe = resolve(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      // Load the framework assembly without module discovery or a compiler.
      "[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
      // Read one framed payload. Waiting for pipe EOF can stall when another
      // Windows process has inherited a copy of the writer's handle.
      '$reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())',
      '$length = $reader.ReadInt32()',
      'if ($length -le 0 -or $length -gt 4259840) { exit 2 }',
      '$inputBytes = $reader.ReadBytes($length)',
      'if ($inputBytes.Length -ne $length) { exit 3 }',
      "$purpose = [Text.Encoding]::UTF8.GetBytes('SpinA.Desktop.ModelProviders.v1')",
      '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
      '$result = [System.Security.Cryptography.ProtectedData]::' + (protect ? 'Protect' : 'Unprotect') + '($inputBytes, $purpose, $scope)',
      '[Console]::OpenStandardOutput().Write($result, 0, $result.Length)',
    ].join('\n');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|SystemDrive|windir|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|ProgramFiles|ProgramData)$/i.test(key)));
    const child = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { env, windowsHide: true, encoding: 'buffer', timeout: 45000, maxBuffer: limit + 65536 },
      (error, output) => {
        if (error?.killed) return reject(new Error('Windows 密钥保护服务超时，本机配置未更改。'));
        if (error || !output?.length) return failed();
        accept(output);
      });
    child.stdin?.on('error', failed);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length);
    child.stdin?.write(header);
    child.stdin?.end(bytes);
  });
}

async function encryptedFile(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > limit + 65536 || stat.size <= signature.length + 4) throw new Error(invalid);
    const bytes = await readFile(file);
    if (!bytes.subarray(0, signature.length).equals(signature) ||
        bytes.readUInt32LE(signature.length) !== bytes.length - signature.length - 4) throw new Error(invalid);
    return bytes;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(invalid);
  }
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

async function decode(bytes) {
  const plain = await crypt(bytes.subarray(signature.length + 4), false);
  try {
    const data = JSON.parse(plain.toString('utf8'));
    if (data?.version !== 1 || !isObject(data.settings)) throw new Error();
    return data.settings;
  } catch { throw new Error(invalid); }
  finally { plain.fill(0); }
}

export function createDesktopVault(stateDir) {
  const file = resolve(stateDir, 'providers.v1.dpapi');
  let operations = Promise.resolve();
  let lastVersion;
  function serialize(operation) {
    const next = operations.then(operation);
    operations = next.catch(() => {});
    return next;
  }
  return {
    read() {
      return serialize(async () => {
        const bytes = await encryptedFile(file);
        const data = bytes ? await decode(bytes) : null;
        lastVersion = bytes ? digest(bytes) : null;
        return data;
      });
    },
    async write(value) {
      if (!isObject(value)) throw new Error('模型配置需为对象。');
      let bytes;
      try { bytes = Buffer.from(JSON.stringify({version: 1, settings: value}), 'utf8'); }
      catch { throw new Error('模型配置格式无效。'); }
      try {
        if (bytes.length > limit) throw new Error('模型配置过大，请减少模型数量。');
        await serialize(async () => {
          const previous = await encryptedFile(file);
          const before = previous ? digest(previous) : null;
          if (lastVersion !== undefined && before !== lastVersion)
            throw new Error('模型配置已被其他窗口更改，请重新打开后再保存。');
          // A write without a previous read must not overwrite unreadable settings.
          if (previous && lastVersion === undefined) await decode(previous);
          const sealed = await crypt(bytes, true);
          const size = Buffer.alloc(4);
          size.writeUInt32LE(sealed.length);
          const wrapped = Buffer.concat([signature, size, sealed]);
          await mkdir(stateDir, { recursive: true });
          const current = await encryptedFile(file);
          if ((current ? digest(current) : null) !== before) throw new Error('模型配置在保存期间发生了变化，请重新打开。');
          try { await replaceFile(file, wrapped); }
          catch { throw new Error('模型配置保存失败，请检查桌面工作区的写入权限。'); }
          lastVersion = digest(wrapped);
        });
      } finally { bytes.fill(0); }
    },
  };
}
