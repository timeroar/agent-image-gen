import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { parseEnvText } from '../scripts/config_lib.mjs';

const cli = fileURLToPath(new URL('../scripts/configure.mjs', import.meta.url));
const webScript = fileURLToPath(new URL('../scripts/configure_web.mjs', import.meta.url));
const FAKE_KEY = 'sk-test-FAKEKEY-0000abcd';

function cleanEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)) continue;
    if (/^(IMAGE_|GROK_|OPENAI_|AGENT_IMAGE_GEN_)/.test(name)) continue;
    env[name] = value;
  }
  return env;
}

async function startWeb(context, extraArgs = [], { command = webScript, sub = [], env = {} } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'aig-web-')));
  const envFile = join(dir, '.env');
  await writeFile(envFile, '# keep\nIMAGE_PROVIDER=openai\nOPENAI_BASE_URL=https://api.example.com/v1\nOPENAI_API_KEY=' + FAKE_KEY + '\nOPENAI_IMAGE_MODEL=gpt-image-2\nIMAGE_TIMEOUT_SECONDS=300\n', { mode: 0o600 });
  const child = spawn(process.execPath, ['--', command, ...sub, '--no-open', '--json-ready', '--env-file', envFile, ...extraArgs], { cwd: dir, env: { ...cleanEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  context.after(async () => {
    child.kill();
    await waitExit(exited);
    await rm(dir, { recursive: true, force: true });
  });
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

async function waitExit(exited, ms = 8000) {
  let timer;
  try {
    return await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('server did not exit')), ms); })]);
  } finally { clearTimeout(timer); }
}

function post(server, path, data, headers = {}) {
  return raw(server.port, {
    method: 'POST', path, body: JSON.stringify(data),
    headers: { Origin: 'http://127.0.0.1:' + server.port, 'Content-Type': 'application/json', 'X-Config-Token': server.token, ...headers },
  });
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
  const a = await startWeb(context, [], { command: cli, sub: ['web'] });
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

test('page switches only the visible provider, preserves both drafts and fills paths only on success', async context => {
  const a = await startWeb(context);
  const page = (await raw(a.port, { path: '/?token=' + a.token })).body;
  assert.match(page, /class="segments"/);
  assert.match(page, /:checked\s*\+\s*span/);
  assert.match(page, /:focus-visible\s*\+\s*span/);
  assert.doesNotMatch(page, /style\.opacity/);
  assert.equal(page.match(/选择 \/ Browse/g)?.length, 2);

  // Run the delivered script with real event dispatch and a minimal form DOM.
  const fields = {};
  for (const [, tag, id] of page.matchAll(/<(\w+[^>]*\bid="([^"]+)"[^>]*)>/g)) {
    fields[id] = Object.assign(new EventTarget(), { value: '', checked: false, hidden: /\bhidden\b/.test(tag), disabled: false });
  }
  const radios = [...page.matchAll(/<input type="radio" name="provider" value="(\w+)"/g)].map(([, value]) => {
    const radio = Object.assign(new EventTarget(), { value });
    radio.click = () => {
      for (const item of radios) item.checked = item === radio;
      radio.dispatchEvent(new Event('change'));
    };
    return radio;
  });
  assert.deepEqual(radios.map(r => r.value), ['grok', 'openai']);
  const document = {
    getElementById: id => fields[id],
    querySelector: () => radios.find(r => r.checked),
    querySelectorAll: () => radios,
  };
  const status = await raw(a.port, { path: '/api/status', headers: { 'X-Config-Token': a.token } });
  const requests = [];
  const replies = [
    JSON.parse(status.body), { ok: true, cancelled: true },
    { ok: false, unavailable: true, error: '请手动输入路径 / Enter the path manually.' },
    new Error('dialog request failed'), { ok: true, path: a.dir }, { ok: true, path: join(a.dir, 'test.log') }, { ok: true },
  ];
  async function fetch(path, options) {
    assert.equal(options.headers['X-Config-Token'], a.token);
    requests.push([path, options.body && JSON.parse(options.body)]);
    const data = replies.shift();
    if (data instanceof Error) throw data;
    return { ok: true, json: async () => data };
  }
  const script = new Script(page.match(/<script>([\s\S]*?)<\/script>/)[1]);
  script.runInNewContext({ document, fetch, location: new URL(a.ready.url), URL, URLSearchParams, Event });
  await setImmediate();
  function visible(provider) {
    for (const radio of radios) {
      assert.equal(radio.checked, radio.value === provider);
      assert.equal(fields[radio.value + '-fields'].hidden, radio.value !== provider);
      assert.equal(fields[radio.value + '_api_key'].disabled, false);
    }
  }
  visible('openai');
  assert.equal(fields.openai_api_key.value, '');
  assert.match(fields.openai_key_state.textContent, /sk-\.\.\.abcd/);
  const draft = {
    grok_base_url: 'https://grok.example.com', grok_model: 'model-a', grok_response_format: 'url',
    grok_api_key: 'sk-test-FAKEKEY-grok', clear_grok_api_key: true,
    openai_base_url: 'https://openai.example.com', openai_model: 'model-b',
    openai_api_key: 'sk-test-FAKEKEY-openai', clear_openai_api_key: false,
  };
  for (const [id, value] of Object.entries(draft)) fields[id][typeof value === 'boolean' ? 'checked' : 'value'] = value;
  const enter = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' });
  radios[0].dispatchEvent(enter);
  assert.ok(enter.defaultPrevented);
  visible('grok');
  radios[1].click();
  visible('openai');

  const click = async id => { fields[id].dispatchEvent(new Event('click')); await setImmediate(); };
  const output = fields.output_dir.value;
  const log = fields.log_file.value;
  await click('pick_output_dir');
  assert.equal(fields.output_dir.value, output);
  assert.notEqual(fields.msg.className, 'bad');
  await click('pick_log_file');
  assert.equal(fields.log_file.value, log);
  assert.match(fields.msg.textContent, /手动输入.*manually/);
  assert.deepEqual(requests.slice(1), [
    ['/api/pick', { kind: 'directory', current: output }],
    ['/api/pick', { kind: 'file', current: log }],
  ]);
  await click('pick_log_file');
  assert.equal(fields.log_file.value, log);
  assert.match(fields.msg.textContent, /手动输入.*manually/);
  await click('pick_output_dir');
  await click('pick_log_file');
  assert.equal(fields.output_dir.value, a.dir);
  assert.equal(fields.log_file.value, join(a.dir, 'test.log'));
  fields.grok_base_url.value = 'invalid';
  fields.form.dispatchEvent(new Event('submit'));
  assert.match(fields.msg.textContent, /Grok Imagine Base URL/);
  visible('openai');
  fields.grok_base_url.value = draft.grok_base_url;
  fields.form.dispatchEvent(new Event('submit'));
  await setImmediate();
  assert.deepEqual(requests.at(-1), ['/api/save', {
    ...draft, provider: 'openai', timeout: '300', output_dir: a.dir, log_file: join(a.dir, 'test.log'),
  }]);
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

test('saving OpenAI also updates the hidden Grok settings and respects each clear checkbox', async context => {
  for (const [clearGrok, clearOpenAI] of [[false, false], [true, false], [false, true]]) {
    const a = await startWeb(context);
    const form = {
      provider: 'openai', grok_base_url: 'https://grok.example.com/v1', grok_model: 'grok-custom',
      grok_response_format: 'url', grok_api_key: 'sk-test-FAKEKEY-grok', clear_grok_api_key: clearGrok,
      openai_base_url: 'https://openai.example.com/v1', openai_model: 'openai-custom',
      openai_api_key: 'sk-test-FAKEKEY-openai', clear_openai_api_key: clearOpenAI,
    };
    const saved = await post(a, '/api/save', form);
    assert.equal(saved.status, 200);
    assert.equal((await waitExit(a.exited)).code, 0);
    const values = parseEnvText(await readFile(a.envFile, 'utf8'));
    assert.equal(values.IMAGE_PROVIDER, 'openai');
    assert.equal(values.GROK_RESPONSE_FORMAT, 'url');
    for (const provider of ['grok', 'openai']) {
      const prefix = provider.toUpperCase();
      const key = form[provider + '_api_key'];
      assert.equal(values[prefix + '_BASE_URL'], form[provider + '_base_url']);
      assert.equal(values[prefix + '_IMAGE_MODEL'], form[provider + '_model']);
      assert.equal(values[prefix + '_API_KEY'], form['clear_' + provider + '_api_key'] ? '' : key);
      assert.ok(!saved.body.includes(key) && !a.output().includes(key));
    }
  }
});

test('pick requires a valid token, local Host, same-origin POST and a supported kind', async context => {
  const a = await startWeb(context, [], { env: { AGENT_IMAGE_GEN_PICKER: process.execPath } });
  const data = { kind: 'directory' };
  const noToken = await raw(a.port, { method: 'POST', path: '/api/pick', headers: { Origin: 'http://127.0.0.1:' + a.port }, body: JSON.stringify(data) });
  assert.equal(noToken.status, 401);
  assert.equal((await post(a, '/api/pick', data, { 'X-Config-Token': 'wrong' })).status, 401);
  assert.equal((await post(a, '/api/pick', data, { Host: 'localhost:' + a.port })).status, 403);
  assert.equal((await post(a, '/api/pick', data, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await post(a, '/api/pick', data, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  for (const invalid of [null, {}, { kind: 'other' }, { kind: ['directory'] }]) {
    assert.equal((await post(a, '/api/pick', invalid)).status, 400);
  }
});

// Node is the stand-in executable on every OS. Its first argument (kind) selects
// the corresponding test script in the server's isolated working directory.
test('pick returns absolute paths, passes current literally and handles cancellation and errors', async context => {
  const a = await startWeb(context, [], { env: { AGENT_IMAGE_GEN_PICKER: process.execPath } });
  await writeFile(join(a.dir, 'directory'), 'process.stdout.write(process.cwd())');
  await writeFile(join(a.dir, 'file'), String.raw`
    const current = process.argv[2];
    if (current === 'cancel') process.exit(1);
    if (current === 'fail') { process.stderr.write('private diagnostic'); process.exit(2); }
    process.stdout.write(current + '\r\n');
  `);
  const pick = async data => JSON.parse((await post(a, '/api/pick', data)).body);
  assert.deepEqual(await pick({ kind: 'directory' }), { ok: true, path: a.dir });
  const current = join(a.dir, '中文 $(touch picker-marker).log');
  assert.deepEqual(await pick({ kind: 'file', current }), { ok: true, path: current });
  await assert.rejects(stat(join(a.dir, 'picker-marker')), { code: 'ENOENT' });
  assert.deepEqual(await pick({ kind: 'file', current: 'cancel' }), { ok: true, cancelled: true });
  for (const invalid of ['fail', 'relative', current + '\nsecond-line']) {
    const result = await pick({ kind: 'file', current: invalid });
    assert.equal(result.ok, false);
    assert.equal(result.unavailable, true);
    assert.match(result.error, /手动输入.*manually/);
    assert.doesNotMatch(result.error, /private diagnostic|picker-marker/);
  }
  assert.doesNotMatch(a.output(), /private diagnostic|picker-marker/);
});

test('missing picker or headless Linux lets users keep entering paths manually', async context => {
  const environments = [{ AGENT_IMAGE_GEN_PICKER: join(tmpdir(), 'aig-no-such-picker') }];
  if (process.platform === 'linux') environments.push({ DISPLAY: '', WAYLAND_DISPLAY: '' });
  for (const env of environments) {
    const a = await startWeb(context, [], { env });
    const response = await post(a, '/api/pick', { kind: 'directory' });
    const result = JSON.parse(response.body);
    assert.equal(result.ok, false);
    assert.equal(result.unavailable, true);
    assert.match(result.error, /手动输入.*manually/);
    assert.equal((await post(a, '/api/save', { output_dir: './manual' })).status, 200);
  }
});

test('a dialog blocks other picks, pauses idle shutdown, and closes with the server', async context => {
  const a = await startWeb(context, ['--idle-timeout', '1'], { env: { AGENT_IMAGE_GEN_PICKER: process.execPath } });
  const started = join(a.dir, 'picker.pid');
  await writeFile(join(a.dir, 'directory'), `
    import('node:fs').then(fs => fs.writeFileSync('picker.pid', String(process.pid)));
    setTimeout(() => process.exit(2), 10000);
  `);
  const pending = post(a, '/api/pick', { kind: 'directory' });
  for (let i = 0; i < 100 && !await stat(started).catch(() => false); i++) await delay(20);
  const pid = Number(await readFile(started, 'utf8'));
  assert.equal((await post(a, '/api/pick', { kind: 'file' })).status, 409);
  await delay(1150);
  assert.equal((await post(a, '/api/cancel', {})).status, 200);
  await pending;
  assert.equal((await waitExit(a.exited)).code, 0);
  assert.match(a.output(), /CONFIG_WEB_EXIT cancelled/);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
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
    const a = await startWeb(context, [], { command });
    const page = await raw(a.port, { path: '/?token=' + a.token });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('</script>'), path);
    assert.ok(!page.body.includes('<\\/script>'), path);
    const inlineScript = page.body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(inlineScript, path);
    assert.doesNotThrow(() => new Script(inlineScript[1]), path);
  }
});
