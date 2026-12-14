import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// A Windows pipe may use the local code page. Escape non-ASCII characters in
// JSON so paths survive the round trip even for an interpreter inside the project.
export async function pythonInfo(command, env = process.env) {
  const script = 'import json,sys; print(json.dumps([sys.executable, "%d.%d" % sys.version_info[:2]], ensure_ascii=True))';
  const { stdout } = await exec(command, ['-c', script], { env, windowsHide: true, timeout: 15000 });
  const [executable, version] = JSON.parse(stdout);
  if (typeof executable !== 'string' || !executable || !/^\d+\.\d+$/.test(version)) throw Error('Python 环境信息无效');
  return { executable, version };
}
