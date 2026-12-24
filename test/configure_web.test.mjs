import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const cli = fileURLToPath(new URL('../scripts/configure.mjs', import.meta.url));
const webScript = fileURLToPath(new URL('../scripts/configure_web.mjs', import.meta.url));
const FAKE_KEY = 'sk-test-FAKEKEY-0000abcd';

function cleanEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)) continue;
    if (/^(IMAGE_|GROK_|OPENAI_)/.test(name)) continue;
    env[name] = value;
  }
  return env;
}

async function startWeb(context, extraArgs = [], command = webScript, sub = []) {
  const dir = await mkdtemp(join(tmpdir(), 'aig-web-'));
  const envFile = join(dir, '.env');
  await writeFile(envFile, '# keep\nIMAGE_PROVIDER=openai\nOPENAI_BASE_URL=https://api.example.com/v1\nOPENAI_API_KEY=' + FAKE_KEY + '\nOPENAI_IMAGE_MODEL=gpt-image-2\nIMAGE_TIMEOUT_SECONDS=300\n', { mode: 0o600 });
  const child = spawn(process.execPath, ['--', command, ...sub, '--no-open', '--json-ready', '--env-file', envFile, ...extraArgs], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('web config did not become ready: ' + stdout + stderr)), 10000);
    child.stdout.on('data', () => {
      const line = stdout.split('\n').find(l => l.startsWith('CONFIG_WEB_READY '));
      if (line) { clearTimeout(timer); resolve(JSON.parse(line.slice('CONFIG_WEB_READY '.length))); }
    });
    child.on('exit', () => { clearTimeout(timer); reject(new Error('exited early: ' + stdout + stderr)); });
  });
  context.after(async () => { child.kill('SIGKILL'); await rm(dir, { recursive: true, force: true }); });
  const token = new URL(ready.url).searchParams.get('token');
  return { dir, envFile, child, ready, token, exited, output: () => stdout + stderr, port: ready.port };
}

function raw(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function waitExit(exited, ms = 8000) {
  return Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit')), ms))]);
}

test('web server binds only to 127.0.0.1 on an ephemeral port with a random token', async context => {
  const a = await startWeb(context);
  const b = await startWeb(context);
  assert.equal(a.ready.host, '127.0.0.1');
  assert.ok(a.port > 0);
  assert.match(a.token, /^[0-9a-f]{48}$/);
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.port, b.port);
});

test('web alias "configure.mjs web" launches the same server', async context => {
  const a = await startWeb(context, [], cli, ['web']);
  const res = await raw(a.port, { path: '/?token=' + a.token });
  assert.equal(res.status, 200);
});

test('rejects missing or wrong tokens with 401', async context => {
  const a = await startWeb(context);
  assert.equal((await raw(a.port, { path: '/' })).status, 401);
  assert.equal((await raw(a.port, { path: '/?token=wrong' })).status, 401);
  assert.equal((await raw(a.port, { path: '/?token=' + 'a'.repeat(48) })).status, 401);
  assert.equal((await raw(a.port, { path: '/api/status' })).status, 401);
  assert.equal((await raw(a.port, { path: '/api/status', headers: { 'X-Config-Token': 'nope' } })).status, 401);
  const save = await raw(a.port, { method: 'POST', path: '/api/save', headers: { Origin: 'http://127.0.0.1:' + a.port, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(save.status, 401);
});

test('rejects bad Host and cross-origin POST requests with 403', async context => {
  const a = await startWeb(context);
  assert.equal((await raw(a.port, { path: '/?token=' + a.token, headers: { Host: 'evil.example:' + a.port } })).status, 403);
  assert.equal((await raw(a.port, { path: '/?token=' + a.token, headers: { Host: 'localhost:' + a.port } })).status, 403);
  const origin = 'http://127.0.0.1:' + a.port;
  const cross = await raw(a.port, { method: 'POST', path: '/api/save', headers: { Origin: 'http://evil.example', 'X-Config-Token': a.token }, body: '{}' });
  assert.equal(cross.status, 403);
  const crossSite = await raw(a.port, { method: 'POST', path: '/api/cancel', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'X-Config-Token': a.token }, body: '{}' });
  assert.equal(crossSite.status, 403);
  const noOrigin = await raw(a.port, { method: 'POST', path: '/api/cancel', headers: { 'X-Config-Token': a.token }, body: '{}' });
  assert.equal(noOrigin.status, 403);
  // Still running after rejected requests.
  assert.equal((await raw(a.port, { path: '/?token=' + a.token })).status, 200);
});

test('serves the page and status with security headers and never exposes stored keys', async context => {
  const a = await startWeb(context);
  const page = await raw(a.port, { path: '/?token=' + a.token });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(!page.body.includes(FAKE_KEY));
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1)[^"'\s]*\.(js|css)/.test(page.body), 'no external scripts');
  const status = await raw(a.port, { path: '/api/status', headers: { 'X-Config-Token': a.token } });
  assert.equal(status.status, 200);
  assert.ok(!status.body.includes(FAKE_KEY));
  const data = JSON.parse(status.body);
  assert.equal(data.openai.api_key.set, true);
  assert.equal(data.openai.api_key.masked, 'sk-...abcd');
  assert.equal(data.provider, 'openai');
});

test('save writes .env with 0600, blank key keeps existing, updates persist, and server exits 0', async context => {
  const a = await startWeb(context);
  const origin = 'http://127.0.0.1:' + a.port;
  const payload = JSON.stringify({ provider: 'grok', grok_base_url: 'https://api.x.ai/v1', grok_model: 'grok-imagine-image', grok_response_format: 'url', grok_api_key: '', openai_api_key: '', timeout: '90', output_dir: './pics', log_file: './logs/x.log' });
  const saved = await raw(a.port, { method: 'POST', path: '/api/save', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Config-Token': a.token, 'Content-Type': 'application/json' }, body: payload });
  assert.equal(saved.status, 200, saved.body);
  const exit = await waitExit(a.exited);
  assert.equal(exit.code, 0);
  const content = await readFile(a.envFile, 'utf8');
  assert.match(content, /^# keep$/m);
  assert.match(content, /^IMAGE_PROVIDER=grok$/m);
  assert.match(content, /^GROK_IMAGE_MODEL=grok-imagine-image$/m);
  assert.match(content, /^GROK_RESPONSE_FORMAT=url$/m);
  assert.match(content, /^OPENAI_API_KEY=sk-test-FAKEKEY-0000abcd$/m);
  assert.match(content, /^IMAGE_TIMEOUT_SECONDS=90$/m);
  assert.match(content, /^IMAGE_OUTPUT_DIR=\.\/pics$/m);
  if (process.platform !== 'win32') assert.equal((await stat(a.envFile)).mode & 0o777, 0o600);
  assert.ok(!a.output().includes(FAKE_KEY));
  assert.match(a.output(), /CONFIG_WEB_EXIT saved/);
});

test('save can replace and clear keys; invalid input is rejected without exiting', async context => {
  const a = await startWeb(context);
  const origin = 'http://127.0.0.1:' + a.port;
  const post = body => raw(a.port, { method: 'POST', path: '/api/save', headers: { Origin: origin, 'X-Config-Token': a.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const bad = await post({ openai_base_url: 'ftp://x' });
  assert.equal(bad.status, 400);
  const badTimeout = await post({ timeout: '0' });
  assert.equal(badTimeout.status, 400);
  const inject = await post({ openai_model: 'a\nEVIL=1' });
  assert.equal(inject.status, 400);
  assert.match(await readFile(a.envFile, 'utf8'), /^OPENAI_API_KEY=sk-test-FAKEKEY-0000abcd$/m);

  const replaced = 'sk-test-NEWKEY-2222zzzz';
  const ok = await post({ openai_api_key: replaced, clear_grok_api_key: false });
  assert.equal(ok.status, 200, ok.body);
  assert.ok(!ok.body.includes(replaced));
  await waitExit(a.exited);
  assert.match(await readFile(a.envFile, 'utf8'), /^OPENAI_API_KEY=sk-test-NEWKEY-2222zzzz$/m);

  const b = await startWeb(context);
  const cleared = await raw(b.port, { method: 'POST', path: '/api/save', headers: { Origin: 'http://127.0.0.1:' + b.port, 'X-Config-Token': b.token }, body: JSON.stringify({ clear_openai_api_key: true }) });
  assert.equal(cleared.status, 200);
  await waitExit(b.exited);
  assert.match(await readFile(b.envFile, 'utf8'), /^OPENAI_API_KEY=$/m);
});

test('cancel exits cleanly without changing .env', async context => {
  const a = await startWeb(context);
  const before = await readFile(a.envFile, 'utf8');
  const res = await raw(a.port, { method: 'POST', path: '/api/cancel', headers: { Origin: 'http://127.0.0.1:' + a.port, 'X-Config-Token': a.token }, body: '{}' });
  assert.equal(res.status, 200);
  const exit = await waitExit(a.exited);
  assert.equal(exit.code, 0);
  assert.equal(await readFile(a.envFile, 'utf8'), before);
  assert.match(a.output(), /CONFIG_WEB_EXIT cancelled/);
});

test('idle timeout shuts the server down', async context => {
  const a = await startWeb(context, ['--idle-timeout', '1']);
  const exit = await waitExit(a.exited, 6000);
  assert.equal(exit.code, 0);
  assert.match(a.output(), /CONFIG_WEB_EXIT idle-timeout/);
});

test('root and plugin pages close the inline script and serve valid JavaScript', async context => {
  for (const path of ['../scripts/configure_web.mjs', '../.plugin/skills/agent-image-gen/scripts/configure_web.mjs']) {
    const command = fileURLToPath(new URL(path, import.meta.url));
    const a = await startWeb(context, [], command);
    const page = await raw(a.port, { path: '/?token=' + a.token });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('</script>'), path);
    assert.ok(!page.body.includes('<\\/script>'), path);
    const inlineScript = page.body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(inlineScript, path);
    assert.doesNotThrow(() => new Script(inlineScript[1]), path);
  }
});
