import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** @param {string} root */
export const profileMarker = root => join(root, '.runtime', 'gpt-account-profile.json');
export const profileParent = () => join(homedir(), '.pi', 'spina-profiles');

/** The workspace pointer contains only a profile name. Pi owns its private auth.json.
 * @param {string} root */
export function selectedGptProfile(root) {
  let text;
  try { text = readFileSync(profileMarker(root), 'utf8'); }
  catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined; throw error; }
  const name = JSON.parse(text).profile;
  if (typeof name !== 'string' || !/^spina-[a-zA-Z0-9]{6}$/.test(name)) throw Error('SpinA 账号配置无效，请重新运行 npm run auth:gpt -- login');
  return join(profileParent(), name);
}

/** @param {string} root */
export function gptRuntimePaths(root) {
  const dir = selectedGptProfile(root);
  return dir ? { authPath:join(dir, 'auth.json'), modelsPath:join(dir, 'models.json') } : {};
}
