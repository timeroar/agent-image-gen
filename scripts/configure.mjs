#!/usr/bin/env node
// In-chat configuration tool for the agent-image-gen skill. Zero dependencies.
// API keys are never printed in plaintext.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfigError, KNOWN_KEYS, SECRET_KEYS, TEMPLATE, applyEnvChanges, buildStatus, defaultEnvFile,
  effectiveValues, fail, isSecretKey, modelsEndpoint, readEnvFile, resolveEffective,
  validateEffective, validateEnvEntry, validateProvider, validateSecret, writeEnvFileAtomic,
} from './config_lib.mjs';

const HELP = 'agent-image-gen configuration tool\n\nUsage: node scripts/configure.mjs <command> [options]\n\nCommands:\n  status [--json]                 Show sanitized configuration status (keys are masked)\n  set [options]                   Write or update settings in .env\n  check | test [--live] [--json]  Validate configuration offline (never generates images)\n  reset (--keys | --all | --unset <KEY>)  Clear keys, restore template, or remove fields\n  web [options]                   Launch the temporary local Web configuration page\n\nset options:\n  --provider <grok|openai>        --base-url <url>           --model <name>\n  --api-key <key>                 (discouraged: visible in shell history; prefer the options below)\n  --api-key-stdin                 Read the API key for the selected provider from stdin\n  --api-key-env <ENV_VAR>         Read the API key for the selected provider from an environment variable\n  --grok-base-url <url>  --grok-api-key <key>  --grok-api-key-stdin  --grok-api-key-env <VAR>\n  --grok-model <name>    --grok-response-format <b64_json|url>\n  --openai-base-url <url>  --openai-api-key <key>  --openai-api-key-stdin  --openai-api-key-env <VAR>\n  --openai-model <name>\n  --timeout <seconds>    --output-dir <path>     --log-file <path>\n\nCommon: --env-file <path>   Use a different .env file (useful for testing)\n';

function parseArgs(argv, spec) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { options._.push(arg); continue; }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const kind = spec[name];
    if (!kind) fail('未知参数：--' + name + '（使用 --help 查看用法）');
    if (kind === 'boolean') { options[name] = true; continue; }
    let value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || (eq === -1 && value.startsWith('--') && kind !== 'secret')) fail('参数 --' + name + ' 缺少值。');
    if (kind === 'multi') (options[name] ||= []).push(value); else options[name] = value;
  }
  return options;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

function envFileFrom(options) {
  return options['env-file'] ? resolve(options['env-file']) : defaultEnvFile;
}

async function status(argv) {
  const options = parseArgs(argv, { json: 'boolean', 'env-file': 'value' });
  const result = await buildStatus(envFileFrom(options));
  if (options.json) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return; }
  const keyLine = info => (info.set ? 'set (' + info.masked + ')' : 'not set');
  const lines = [
    'agent-image-gen configuration status',
    '  env file:        ' + result.env_file + (result.env_file_exists ? '' : ' (not found)'),
    '  configured:      ' + (result.configured ? 'yes' : 'no'),
    '  provider:        ' + result.provider,
    '  base URL:        ' + result.base_url + (result.base_url_source ? ' [' + result.base_url_source + ']' : ''),
    '  model:           ' + result.model + (result.model_source ? ' [' + result.model_source + ']' : ''),
    '  response format: ' + (result.response_format ?? 'n/a (openai provider)'),
    '  timeout:         ' + result.timeout_seconds + ' s',
    '  output dir:      ' + result.output_dir,
    '  log file:        ' + result.log_file,
    '  active API key:  ' + keyLine(result.api_key) + (result.api_key.source ? ' [' + result.api_key.source + ']' : ''),
    '  IMAGE_API_KEY:   ' + keyLine(result.keys.IMAGE_API_KEY),
    '  GROK_API_KEY:    ' + keyLine(result.keys.GROK_API_KEY),
    '  OPENAI_API_KEY:  ' + keyLine(result.keys.OPENAI_API_KEY),
  ];
  for (const problem of result.problems) lines.push('  ! ' + problem);
  process.stdout.write(lines.join('\n') + '\n');
}

const SET_SPEC = {
  provider: 'value', 'base-url': 'value', 'api-key': 'secret', 'api-key-stdin': 'boolean', 'api-key-env': 'value',
  model: 'value', 'grok-base-url': 'value', 'grok-api-key': 'secret', 'grok-api-key-stdin': 'boolean', 'grok-api-key-env': 'value',
  'grok-model': 'value', 'grok-response-format': 'value', 'openai-base-url': 'value', 'openai-api-key': 'secret',
  'openai-api-key-stdin': 'boolean', 'openai-api-key-env': 'value', 'openai-model': 'value', timeout: 'value',
  'output-dir': 'value', 'log-file': 'value', 'env-file': 'value', json: 'boolean',
};

async function set(argv) {
  const options = parseArgs(argv, SET_SPEC);
  if (options._.length) fail('set 不接受位置参数。');
  const envFile = envFileFrom(options);
  const file = await readEnvFile(envFile);
  const updates = {};
  const direct = {
    provider: 'IMAGE_PROVIDER', 'base-url': 'IMAGE_BASE_URL', model: 'IMAGE_MODEL',
    'grok-base-url': 'GROK_BASE_URL', 'grok-api-key': 'GROK_API_KEY', 'grok-model': 'GROK_IMAGE_MODEL',
    'grok-response-format': 'GROK_RESPONSE_FORMAT', 'openai-base-url': 'OPENAI_BASE_URL',
    'openai-api-key': 'OPENAI_API_KEY', 'openai-model': 'OPENAI_IMAGE_MODEL', timeout: 'IMAGE_TIMEOUT_SECONDS',
    'output-dir': 'IMAGE_OUTPUT_DIR', 'log-file': 'IMAGE_LOG_FILE',
  };
  for (const [flag, name] of Object.entries(direct)) {
    if (options[flag] !== undefined) updates[name] = validateEnvEntry(name, options[flag]);
  }
  const currentProvider = updates.IMAGE_PROVIDER || effectiveValues(file.values).IMAGE_PROVIDER?.trim().toLowerCase() || 'grok';
  validateProvider(currentProvider);

  const genericSources = ['api-key', 'api-key-stdin', 'api-key-env'].filter(flag => options[flag] !== undefined);
  if (genericSources.length > 1) fail('--api-key、--api-key-stdin 和 --api-key-env 只能使用其中一个。');
  const keyJobs = [];
  if (genericSources.length === 1) keyJobs.push({ prefix: '', target: currentProvider.toUpperCase() + '_API_KEY' });
  for (const provider of ['grok', 'openai']) {
    const flags = ['api-key', 'api-key-stdin', 'api-key-env'].map(suffix => provider + '-' + suffix).filter(flag => options[flag] !== undefined);
    if (flags.length > 1) fail('--' + provider + '-api-key、-stdin 和 -env 只能使用其中一个。');
    if (flags.length === 1) keyJobs.push({ prefix: provider + '-', target: provider.toUpperCase() + '_API_KEY' });
  }
  let stdinUsed = false;
  for (const job of keyJobs) {
    let value;
    if (options[job.prefix + 'api-key'] !== undefined) value = options[job.prefix + 'api-key'];
    else if (options[job.prefix + 'api-key-stdin']) {
      if (stdinUsed) fail('stdin 只能用于读取一个 API Key。');
      stdinUsed = true;
      value = await readStdin();
    } else {
      const variable = options[job.prefix + 'api-key-env'];
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) fail('无效的环境变量名。');
      value = process.env[variable];
      if (value === undefined) fail('环境变量 ' + variable + ' 未设置。');
    }
    value = validateSecret(job.target, value);
    if (!value) fail('API Key 不能为空；如需清除请使用 reset --keys 或 reset --unset。');
    updates[job.target] = value;
  }
  if (Object.keys(updates).length === 0) fail('没有需要写入的配置项（使用 --help 查看用法）。');
  const base = file.exists ? file.content : TEMPLATE;
  await writeEnvFileAtomic(envFile, applyEnvChanges(base, updates));
  const names = Object.keys(updates);
  if (options.json) {
    process.stdout.write(JSON.stringify({ ok: true, env_file: envFile, updated: names }) + '\n');
  } else {
    process.stdout.write('已更新 ' + envFile + '：' + names.join(', ') + '（权限 0600；密钥不会显示）\n');
  }
}

async function check(argv) {
  const options = parseArgs(argv, { live: 'boolean', json: 'boolean', 'env-file': 'value' });
  const envFile = envFileFrom(options);
  const file = await readEnvFile(envFile);
  const effective = resolveEffective(effectiveValues(file.values));
  const result = await validateEffective(effective, { envFile });
  const report = { ok: result.ok, provider: effective.provider, problems: [...result.problems], live: null };
  if (options.live && result.ok) {
    const endpoint = modelsEndpoint(effective.baseUrl);
    try {
      const response = await fetch(endpoint, {
        method: 'GET', headers: { Authorization: 'Bearer ' + effective.apiKey, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(Math.min(Number(effective.timeout) || 30, 30) * 1000),
      });
      await response.body?.cancel().catch(() => {});
      report.live = { endpoint, status: response.status, ok: response.ok };
      if (!response.ok) { report.ok = false; report.problems.push('在线探测失败：GET /models 返回 HTTP ' + response.status + '。'); }
    } catch {
      report.live = { endpoint, status: null, ok: false };
      report.ok = false;
      report.problems.push('在线探测失败：无法连接 ' + endpoint + '。');
    }
  }
  if (options.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    const lines = [report.ok ? '配置检查通过（离线检查' + (options.live ? ' + 在线探测' : '') + '，未发起任何生图请求）。' : '配置检查未通过：'];
    for (const problem of report.problems) lines.push('  ! ' + problem);
    if (report.live?.ok) lines.push('  在线探测：GET ' + report.live.endpoint + ' -> HTTP ' + report.live.status);
    process.stdout.write(lines.join('\n') + '\n');
  }
  if (!report.ok) process.exitCode = 1;
}

async function reset(argv) {
  const options = parseArgs(argv, { keys: 'boolean', all: 'boolean', unset: 'multi', 'env-file': 'value', json: 'boolean' });
  const modes = [options.keys, options.all, options.unset].filter(Boolean).length;
  if (modes !== 1) fail('reset 需要且只能指定 --keys、--all 或 --unset <KEY> 之一。');
  const envFile = envFileFrom(options);
  const file = await readEnvFile(envFile);
  let content;
  let summary;
  if (options.all) {
    content = TEMPLATE;
    summary = '已恢复为安全模板默认值（所有密钥为空）';
  } else if (options.keys) {
    const cleared = {};
    const present = new Set([...Object.keys(file.values), ...SECRET_KEYS].filter(isSecretKey));
    for (const name of present) cleared[name] = '';
    content = applyEnvChanges(file.exists ? file.content : TEMPLATE, cleared);
    summary = '已清除密钥：' + [...present].join(', ');
  } else {
    const names = options.unset.map(name => name.trim());
    for (const name of names) if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) fail('无效的配置项名称。');
    content = applyEnvChanges(file.exists ? file.content : TEMPLATE, {}, names);
    summary = '已移除：' + names.join(', ');
  }
  await writeEnvFileAtomic(envFile, content);
  process.stdout.write(options.json ? JSON.stringify({ ok: true, env_file: envFile, summary }) + '\n' : summary + '（' + envFile + '）\n');
}

async function web(argv) {
  // Run in-process so signals, exit codes, and shutdown behave exactly as for configure_web.mjs.
  process.argv = [process.argv[0], fileURLToPath(new URL('./configure_web.mjs', import.meta.url)), ...argv];
  await import('./configure_web.mjs');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') { process.stdout.write(HELP); return; }
  if (command === 'status') return status(rest);
  if (command === 'set') return set(rest);
  if (command === 'check' || command === 'test') return check(rest);
  if (command === 'reset') return reset(rest);
  if (command === 'web') return web(rest);
  fail('未知命令：' + command + '（使用 --help 查看用法）');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : '配置操作失败。');
  process.exitCode = 1;
}
