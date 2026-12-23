// Shared, zero-dependency helpers for the agent-image-gen configuration tools.
// Nothing in this module ever prints an API key in plaintext.
import { randomBytes } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const skillDirectory = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const defaultEnvFile = join(skillDirectory, '.env');

export const PROVIDERS = ['grok', 'openai'];
export const RESPONSE_FORMATS = ['b64_json', 'url'];
export const SECRET_KEYS = ['IMAGE_API_KEY', 'GROK_API_KEY', 'OPENAI_API_KEY'];
export const KNOWN_KEYS = [
  'IMAGE_PROVIDER', 'IMAGE_BASE_URL', 'IMAGE_API_KEY', 'IMAGE_MODEL',
  'IMAGE_TIMEOUT_SECONDS', 'IMAGE_OUTPUT_DIR', 'IMAGE_LOG_FILE',
  'GROK_BASE_URL', 'GROK_API_KEY', 'GROK_IMAGE_MODEL', 'GROK_RESPONSE_FORMAT',
  'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_IMAGE_MODEL',
  'OPENAI_IMAGE_TIMEOUT_SECONDS', 'OPENAI_IMAGE_OUTPUT_DIR', 'OPENAI_IMAGE_LOG_FILE',
];
export const TEMPLATE = 'IMAGE_PROVIDER=grok\nIMAGE_BASE_URL=\nIMAGE_API_KEY=\nIMAGE_MODEL=\nIMAGE_TIMEOUT_SECONDS=300\nIMAGE_OUTPUT_DIR=./output\nIMAGE_LOG_FILE=./logs/image-generation.log\n\n# Grok Imagine defaults\nGROK_BASE_URL=https://api.x.ai/v1\nGROK_API_KEY=\nGROK_IMAGE_MODEL=grok-imagine-image-2.0\nGROK_RESPONSE_FORMAT=b64_json\n\n# OpenAI-compatible alternative; switch IMAGE_PROVIDER=openai to use it\nOPENAI_BASE_URL=https://api.openai.com/v1\nOPENAI_API_KEY=\nOPENAI_IMAGE_MODEL=gpt-image-2\nOPENAI_IMAGE_TIMEOUT_SECONDS=300\nOPENAI_IMAGE_OUTPUT_DIR=./output\nOPENAI_IMAGE_LOG_FILE=./logs/image-generation.log\n';

export class ConfigError extends Error {}
export function fail(message) { throw new ConfigError(message); }

export function isSecretKey(name) { return SECRET_KEYS.includes(name) || /KEY|TOKEN|SECRET|PASSWORD/i.test(name); }

export function maskSecret(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (text.length < 12) return '[set]';
  return text.slice(0, 3) + '...' + text.slice(-4);
}

// ---------- parsing / serialization ----------

export function parseEnvText(content) {
  const values = {};
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim().replace(/^export\s+/, '');
    const value = line.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    values[name] = value;
  }
  return values;
}

export async function readEnvFile(path) {
  try {
    const content = await readFile(path, 'utf8');
    return { exists: true, content, values: parseEnvText(content) };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, content: '', values: {} };
    fail('无法读取配置文件。');
  }
}

// Effective values: process environment wins over the .env file, matching generate_image.mjs.
export function effectiveValues(fileValues, processEnv = process.env) {
  const merged = { ...fileValues };
  for (const name of Object.keys(processEnv)) {
    if (processEnv[name] !== undefined && (KNOWN_KEYS.includes(name) || name in fileValues)) merged[name] = processEnv[name];
  }
  return merged;
}

function formatValue(value) {
  if (value === '') return '';
  if (/^\s|\s$|\s#|["']/.test(value)) {
    if (!value.includes('"')) return '"' + value + '"';
    if (!value.includes("'")) return "'" + value + "'";
    fail('配置值不能同时包含单引号和双引号。');
  }
  return value;
}

export function hasControlChars(value) {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(value);
}

// Apply updates (name -> string) and removals (array of names) while keeping comments, blank lines,
// unknown keys and ordering intact.
export function applyEnvChanges(content, updates = {}, removals = []) {
  const removeSet = new Set(removals);
  const pending = new Map(Object.entries(updates));
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content === '' ? [] : content.split(/\r?\n/);
  const trailingNewline = content === '' || /\r?\n$/.test(content);
  if (trailingNewline && lines.length && lines[lines.length - 1] === '') lines.pop();
  const output = [];
  for (const raw of lines) {
    const line = raw.trim();
    const separator = line.indexOf('=');
    if (!line || line.startsWith('#') || separator <= 0) { output.push(raw); continue; }
    const name = line.slice(0, separator).trim().replace(/^export\s+/, '');
    if (removeSet.has(name)) continue;
    if (pending.has(name)) {
      output.push(name + '=' + formatValue(pending.get(name)));
      pending.delete(name);
      continue;
    }
    output.push(raw);
  }
  for (const [name, value] of pending) output.push(name + '=' + formatValue(value));
  return output.length ? output.join(eol) + eol : '';
}

export async function writeEnvFileAtomic(path, content) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, '.' + randomBytes(8).toString('hex') + '.env.tmp');
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600).catch(() => {});
    await rename(temporary, path);
    await chmod(path, 0o600).catch(() => {});
  } catch (error) {
    await unlink(temporary).catch(() => {});
    fail('写入配置文件失败，请检查目录权限。');
  }
}

// ---------- validation ----------

export function validateValueText(name, value) {
  if (typeof value !== 'string') fail(name + ' 的值必须是字符串。');
  if (hasControlChars(value)) fail(name + ' 的值不能包含换行或控制字符。');
  if (value.length > 4096) fail(name + ' 的值过长。');
  return value.trim();
}

export function validateProvider(value) {
  const provider = validateValueText('IMAGE_PROVIDER', value).toLowerCase();
  if (!PROVIDERS.includes(provider)) fail('provider 只支持 grok 或 openai。');
  return provider;
}

export function validateUrl(name, value) {
  const text = validateValueText(name, value);
  if (text === '') return '';
  let url;
  try { url = new URL(text); } catch { fail(name + ' 必须是有效的 HTTP(S) 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol)) fail(name + ' 仅支持 http 或 https 地址。');
  if (url.username || url.password || url.search || url.hash) fail(name + ' 不能包含用户名、密码、查询参数或片段。');
  return text;
}

export function validateTimeout(name, value) {
  const text = validateValueText(name, String(value));
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < 1 || number > 3600) fail(name + ' 必须是 1 到 3600 之间的整数（秒）。');
  return text;
}

export function validateResponseFormat(value) {
  const text = validateValueText('GROK_RESPONSE_FORMAT', value).toLowerCase();
  if (text && !RESPONSE_FORMATS.includes(text)) fail('GROK_RESPONSE_FORMAT 只支持 b64_json 或 url。');
  return text;
}

export function validateSecret(name, value) {
  const text = validateValueText(name, value);
  if (/\s/.test(text)) fail(name + ' 不能包含空白字符。');
  return text;
}

export function validatePlain(name, value) {
  return validateValueText(name, value);
}

const URL_KEYS = ['IMAGE_BASE_URL', 'GROK_BASE_URL', 'OPENAI_BASE_URL'];
const TIMEOUT_KEYS = ['IMAGE_TIMEOUT_SECONDS', 'OPENAI_IMAGE_TIMEOUT_SECONDS'];

export function validateEnvEntry(name, value) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) fail('无效的配置项名称：' + name);
  if (name === 'IMAGE_PROVIDER') return validateProvider(value);
  if (URL_KEYS.includes(name)) return validateUrl(name, value);
  if (TIMEOUT_KEYS.includes(name)) return value.trim() === '' ? '' : validateTimeout(name, value);
  if (name === 'GROK_RESPONSE_FORMAT') return validateResponseFormat(value);
  if (isSecretKey(name)) return validateSecret(name, value);
  return validatePlain(name, value);
}

// ---------- effective configuration (mirrors generate_image.mjs) ----------

export function resolveEffective(env) {
  const provider = (env.IMAGE_PROVIDER?.trim().toLowerCase() || 'grok');
  const prefix = provider.toUpperCase();
  const pick = (...names) => {
    for (const name of names) {
      const value = env[name]?.trim();
      if (value) return { value, source: name };
    }
    return null;
  };
  const keyPick = ['grok', 'openai'].includes(provider)
    ? (pick(prefix + '_API_KEY', 'IMAGE_API_KEY') || { value: '', source: null })
    : { value: '', source: null };
  const basePick = ['grok', 'openai'].includes(provider)
    ? (pick(prefix + '_BASE_URL', 'IMAGE_BASE_URL') || { value: provider === 'grok' ? 'https://api.x.ai/v1' : 'https://api.openai.com/v1', source: 'default' })
    : { value: '', source: null };
  const modelPick = ['grok', 'openai'].includes(provider)
    ? (pick(prefix + '_IMAGE_MODEL', 'IMAGE_MODEL') || { value: provider === 'grok' ? 'grok-imagine-image-2.0' : 'gpt-image-2', source: 'default' })
    : { value: '', source: null };
  const timeoutPick = pick('IMAGE_TIMEOUT_SECONDS', 'OPENAI_IMAGE_TIMEOUT_SECONDS') || { value: '300', source: 'default' };
  const outputPick = pick('IMAGE_OUTPUT_DIR', 'OPENAI_IMAGE_OUTPUT_DIR') || { value: './output', source: 'default' };
  const logPick = pick('IMAGE_LOG_FILE', 'OPENAI_IMAGE_LOG_FILE') || { value: './logs/image-generation.log', source: 'default' };
  return {
    provider,
    baseUrl: basePick.value, baseUrlSource: basePick.source,
    apiKey: keyPick.value, apiKeySource: keyPick.source,
    model: modelPick.value, modelSource: modelPick.source,
    responseFormat: provider === 'grok' ? (env.GROK_RESPONSE_FORMAT?.trim() || 'b64_json') : null,
    timeout: timeoutPick.value,
    outputDir: outputPick.value,
    logFile: logPick.value,
  };
}

export async function buildStatus(envFile, processEnv = process.env) {
  const file = await readEnvFile(envFile);
  const env = effectiveValues(file.values, processEnv);
  const effective = resolveEffective(env);
  const keys = {};
  for (const name of SECRET_KEYS) {
    const fromFile = file.values[name]?.trim();
    const fromProcess = processEnv[name]?.trim();
    const value = fromProcess || fromFile || '';
    keys[name] = { set: Boolean(value), masked: value ? maskSecret(value) : null, source: fromProcess ? 'environment' : fromFile ? 'env_file' : null };
  }
  const check = await validateEffective(effective, { envFile });
  return {
    configured: check.ok,
    env_file: envFile,
    env_file_exists: file.exists,
    provider: effective.provider,
    base_url: effective.baseUrl,
    base_url_source: effective.baseUrlSource,
    model: effective.model,
    model_source: effective.modelSource,
    response_format: effective.responseFormat,
    timeout_seconds: effective.timeout,
    output_dir: effective.outputDir,
    log_file: effective.logFile,
    api_key: { set: Boolean(effective.apiKey), masked: effective.apiKey ? maskSecret(effective.apiKey) : null, source: effective.apiKeySource },
    keys,
    problems: check.problems,
  };
}

async function directoryWritable(target) {
  // Walk up to the nearest existing ancestor and test write permission there.
  let current = resolve(target);
  for (;;) {
    try {
      const info = await stat(current);
      if (!info.isDirectory()) return false;
      await access(current, constants.W_OK);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

export async function validateEffective(effective, { envFile } = {}) {
  const problems = [];
  if (!PROVIDERS.includes(effective.provider)) problems.push('IMAGE_PROVIDER 只支持 grok 或 openai。');
  if (!effective.apiKey) problems.push('未配置 API Key（' + effective.provider.toUpperCase() + '_API_KEY 或 IMAGE_API_KEY）。');
  else if (hasControlChars(effective.apiKey)) problems.push('API Key 含有非法字符。');
  try { if (!effective.baseUrl) fail('empty'); validateUrl('BASE_URL', effective.baseUrl); } catch { problems.push('Base URL 不是有效的 HTTP(S) 地址。'); }
  if (!effective.model || hasControlChars(effective.model)) problems.push('模型名称无效。');
  try { validateTimeout('IMAGE_TIMEOUT_SECONDS', effective.timeout); } catch { problems.push('超时时间必须是 1 到 3600 之间的整数。'); }
  if (effective.responseFormat && !RESPONSE_FORMATS.includes(effective.responseFormat)) problems.push('GROK_RESPONSE_FORMAT 只支持 b64_json 或 url。');
  if (!(await directoryWritable(effective.outputDir))) problems.push('输出目录不可写：' + effective.outputDir);
  if (!(await directoryWritable(dirname(resolve(effective.logFile))))) problems.push('日志目录不可写：' + dirname(resolve(effective.logFile)));
  if (envFile) {
    const file = await readEnvFile(envFile);
    if (file.exists && process.platform !== 'win32') {
      const info = await stat(envFile);
      if ((info.mode & 0o077) !== 0) problems.push('配置文件权限过宽，建议设为 0600（chmod 600）。');
    }
  }
  return { ok: problems.length === 0, problems };
}

export function modelsEndpoint(baseUrl) {
  const endpoint = new URL(baseUrl);
  const pathname = endpoint.pathname.replace(/\/+$/, '');
  const base = pathname.replace(/\/images\/(generations|edits)$/, '');
  endpoint.pathname = (base || (pathname ? '' : '/v1')) + '/models';
  return endpoint.toString();
}
