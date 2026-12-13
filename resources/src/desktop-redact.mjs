import { stripVTControlCharacters } from 'node:util';

export function redactor(env) {
  const secrets = Object.entries(env).filter(([k, v]) =>
    /KEY|TOKEN|SECRET|PASS(?:WORD|WD)?|CREDENTIAL|COOKIE|AUTH|PROXY/i.test(k) && v?.length >= 4).map(([, v]) => v);
  return value => {
    let text = stripVTControlCharacters(String(value ?? ''));
    for (const secret of secrets) text = text.replaceAll(secret, '[已隐藏]');
    return text.replace(/\b(?:sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/gi, '[已隐藏]')
      .replace(/\b(Bearer\s+|(?:[\w-]*(?:api[_-]?key|token|password|secret|cookie|authorization))["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',}]+/gi, '$1[已隐藏]');
  };
}
