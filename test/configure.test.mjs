import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/configure.mjs', import.meta.url));
const FAKE_KEY = 'sk-test-FAKEKEY-0000abcd';
const FAKE_GROK = 'xai-fake-GROKKEY-1111wxyz';

// Child environment without any inherited credentials, so results are deterministic and no real key is read.
function cleanEnv(extra = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)) continue;
    if (/^(IMAGE_|GROK_|OPENAI_)/.test(name)) continue;
    env[name] = value;
  }
  return { ...env, ...extra };
}

function run(args, { input, env } = {}) {
  return new Promise(resolve => {
    // "node --" stops Node from treating the script option --env-file as its own option.
    const child = execFile(process.execPath, ['--', script, ...args], { env: env ?? cleanEnv(), timeout: 20000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

async function tempDir(context) {
  const dir = await mkdtemp(join(tmpdir(), 'aig-config-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const mode = async path => (await stat(path)).mode & 0o777;
const noPlaintext = (result, ...secrets) => {
  for (const secret of secrets) {
    assert.ok(!result.stdout.includes(secret), 'stdout leaked a key');
    assert.ok(!result.stderr.includes(secret), 'stderr leaked a key');
  }
};

test('status reports unconfigured state without secrets', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  const text = await run(['status', '--env-file', envFile]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /not found/);
  assert.match(text.stdout, /configured:\s+no/);
  const json = await run(['status', '--json', '--env-file', envFile]);
  const data = JSON.parse(json.stdout);
  assert.equal(data.configured, false);
  assert.equal(data.env_file_exists, false);
  assert.equal(data.provider, 'grok');
  assert.equal(data.base_url, 'https://api.x.ai/v1');
  assert.equal(data.api_key.set, false);
});

test('status masks keys and never prints plaintext (text and --json)', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'IMAGE_PROVIDER=openai\nOPENAI_API_KEY=' + FAKE_KEY + '\nGROK_API_KEY=' + FAKE_GROK + '\n', { mode: 0o600 });
  for (const args of [['status'], ['status', '--json']]) {
    const result = await run([...args, '--env-file', envFile]);
    assert.equal(result.code, 0, result.stderr);
    noPlaintext(result, FAKE_KEY, FAKE_GROK);
    assert.match(result.stdout, /sk-\.\.\.abcd/);
  }
  const data = JSON.parse((await run(['status', '--json', '--env-file', envFile])).stdout);
  assert.equal(data.configured, true);
  assert.equal(data.provider, 'openai');
  assert.equal(data.base_url, 'https://api.openai.com/v1');
  assert.equal(data.api_key.masked, 'sk-...abcd');
  assert.equal(data.keys.GROK_API_KEY.masked, 'xai...wxyz');
});

test('short keys are shown as [set] instead of a preview', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'GROK_API_KEY=shortkey\n', { mode: 0o600 });
  const result = await run(['status', '--json', '--env-file', envFile]);
  noPlaintext(result, 'shortkey');
  assert.equal(JSON.parse(result.stdout).keys.GROK_API_KEY.masked, '[set]');
});

test('set creates .env from template with 0600 permissions and stores provider key', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  const result = await run(['set', '--env-file', envFile, '--provider', 'openai', '--openai-base-url', 'https://api.example.com/v1', '--api-key', FAKE_KEY, '--timeout', '120']);
  assert.equal(result.code, 0, result.stderr);
  noPlaintext(result, FAKE_KEY);
  const content = await readFile(envFile, 'utf8');
  assert.match(content, /^IMAGE_PROVIDER=openai$/m);
  assert.match(content, /^OPENAI_BASE_URL=https:\/\/api\.example\.com\/v1$/m);
  assert.match(content, /^OPENAI_API_KEY=sk-test-FAKEKEY-0000abcd$/m);
  assert.match(content, /^IMAGE_TIMEOUT_SECONDS=120$/m);
  assert.match(content, /^# Grok Imagine defaults$/m);
  if (process.platform !== 'win32') assert.equal(await mode(envFile), 0o600);
});

test('set preserves comments, unknown keys, ordering and untouched values', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  const original = '# my comment\nIMAGE_PROVIDER=grok\nCUSTOM_FLAG=keep-me\n\nGROK_API_KEY=old\nGROK_IMAGE_MODEL=grok-imagine-image-2.0\n';
  await writeFile(envFile, original, { mode: 0o644 });
  const result = await run(['set', '--env-file', envFile, '--grok-model', 'grok-imagine-image', '--output-dir', './my output', '--log-file', './logs/x.log']);
  assert.equal(result.code, 0, result.stderr);
  const content = await readFile(envFile, 'utf8');
  assert.equal(content, '# my comment\nIMAGE_PROVIDER=grok\nCUSTOM_FLAG=keep-me\n\nGROK_API_KEY=old\nGROK_IMAGE_MODEL=grok-imagine-image\nIMAGE_OUTPUT_DIR=./my output\nIMAGE_LOG_FILE=./logs/x.log\n');
  if (process.platform !== 'win32') assert.equal(await mode(envFile), 0o600);
});

test('set reads keys from stdin and from an environment variable', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  const stdin = await run(['set', '--env-file', envFile, '--provider', 'grok', '--api-key-stdin'], { input: FAKE_GROK + '\n' });
  assert.equal(stdin.code, 0, stdin.stderr);
  noPlaintext(stdin, FAKE_GROK);
  assert.match(await readFile(envFile, 'utf8'), /^GROK_API_KEY=xai-fake-GROKKEY-1111wxyz$/m);

  const fromEnv = await run(['set', '--env-file', envFile, '--openai-api-key-env', 'MY_TEMP_KEY'], { env: cleanEnv({ MY_TEMP_KEY: FAKE_KEY }) });
  assert.equal(fromEnv.code, 0, fromEnv.stderr);
  noPlaintext(fromEnv, FAKE_KEY);
  assert.match(await readFile(envFile, 'utf8'), /^OPENAI_API_KEY=sk-test-FAKEKEY-0000abcd$/m);

  const missing = await run(['set', '--env-file', envFile, '--api-key-env', 'NOT_DEFINED_KEY_VAR']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /NOT_DEFINED_KEY_VAR/);
});

test('set rejects invalid provider, URL, timeout, response format and newline injection', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'IMAGE_PROVIDER=grok\n', { mode: 0o600 });
  const cases = [
    [['--provider', 'azure'], /grok 或 openai/],
    [['--base-url', 'ftp://example.com'], /http/],
    [['--openai-base-url', 'not a url'], /HTTP/],
    [['--base-url', 'https://user:pass@example.com/v1'], /用户名/],
    [['--timeout', '0'], /1 到 3600/],
    [['--timeout', 'abc'], /1 到 3600/],
    [['--grok-response-format', 'png'], /b64_json/],
    [['--model', 'a\nINJECTED=1'], /换行/],
    [['--grok-api-key', 'abc\nINJECTED=1'], /换行/],
    [['--grok-api-key', 'has space'], /空白/],
    [['--api-key', FAKE_KEY, '--api-key-stdin'], /只能使用其中一个/],
  ];
  for (const [args, pattern] of cases) {
    const result = await run(['set', '--env-file', envFile, ...args]);
    assert.equal(result.code, 1, 'expected failure for ' + args.join(' '));
    assert.match(result.stderr, pattern, args.join(' '));
    noPlaintext(result, FAKE_KEY);
  }
  assert.equal(await readFile(envFile, 'utf8'), 'IMAGE_PROVIDER=grok\n');
});

test('check / test validate offline and fail on missing key or bad values', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  const missing = await run(['check', '--env-file', envFile]);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /API Key/);

  await writeFile(envFile, 'IMAGE_PROVIDER=openai\nOPENAI_API_KEY=' + FAKE_KEY + '\nIMAGE_OUTPUT_DIR=' + dir + '/out\nIMAGE_LOG_FILE=' + dir + '/logs/a.log\n', { mode: 0o600 });
  const ok = await run(['test', '--env-file', envFile]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /通过/);
  noPlaintext(ok, FAKE_KEY);

  await writeFile(envFile, 'IMAGE_PROVIDER=openai\nOPENAI_API_KEY=' + FAKE_KEY + '\nOPENAI_BASE_URL=ftp://bad\nIMAGE_TIMEOUT_SECONDS=99999\n', { mode: 0o600 });
  const bad = await run(['check', '--json', '--env-file', envFile]);
  assert.equal(bad.code, 1);
  const report = JSON.parse(bad.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some(p => /Base URL/.test(p)));
  assert.ok(report.problems.some(p => /超时/.test(p)));
  noPlaintext(bad, FAKE_KEY);
});

test('check warns when .env permissions are too open', async context => {
  if (process.platform === 'win32') return;
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'GROK_API_KEY=' + FAKE_GROK + '\n');
  await chmod(envFile, 0o644);
  const result = await run(['check', '--env-file', envFile]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /0600/);
});

test('reset supports --unset, --keys and --all', async context => {
  const dir = await tempDir(context);
  const envFile = join(dir, '.env');
  const original = '# c\nIMAGE_PROVIDER=openai\nIMAGE_MODEL=custom\nGROK_API_KEY=' + FAKE_GROK + '\nOPENAI_API_KEY=' + FAKE_KEY + '\n';
  await writeFile(envFile, original, { mode: 0o600 });

  let result = await run(['reset', '--unset', 'IMAGE_MODEL', '--env-file', envFile]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(envFile, 'utf8'), '# c\nIMAGE_PROVIDER=openai\nGROK_API_KEY=' + FAKE_GROK + '\nOPENAI_API_KEY=' + FAKE_KEY + '\n');

  result = await run(['reset', '--keys', '--env-file', envFile]);
  assert.equal(result.code, 0, result.stderr);
  noPlaintext(result, FAKE_KEY, FAKE_GROK);
  let content = await readFile(envFile, 'utf8');
  assert.match(content, /^GROK_API_KEY=$/m);
  assert.match(content, /^OPENAI_API_KEY=$/m);
  assert.match(content, /^IMAGE_PROVIDER=openai$/m);

  result = await run(['reset', '--all', '--env-file', envFile]);
  assert.equal(result.code, 0, result.stderr);
  content = await readFile(envFile, 'utf8');
  assert.match(content, /^IMAGE_PROVIDER=grok$/m);
  assert.match(content, /^OPENAI_BASE_URL=https:\/\/api\.openai\.com\/v1$/m);
  assert.doesNotMatch(content, /IMAGE_MODEL=custom/);
  if (process.platform !== 'win32') assert.equal(await mode(envFile), 0o600);

  const invalid = await run(['reset', '--env-file', envFile]);
  assert.equal(invalid.code, 1);
});

test('unknown commands and options fail cleanly', async () => {
  const result = await run(['nope']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /未知命令/);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /status/);
});
