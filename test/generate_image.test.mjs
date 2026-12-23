import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/generate_image.mjs', import.meta.url));
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

async function fixture(context, handler) {
  const outputDir = await mkdtemp(join(process.cwd(), 'tmp-image-'));
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const payload = request.headers['content-type'].startsWith('multipart/')
      ? await new Response(bytes, { headers: request.headers }).formData()
      : JSON.parse(bytes.toString('utf8'));
    requests.push({ request, payload });
    handler?.(request, response, payload);
    if (!handler) response.end(JSON.stringify({ created: 123, data: [{ b64_json: pngBase64, revised_prompt: 'revised' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(outputDir, { recursive: true, force: true });
  });
  return { outputDir, requests, baseURL: `http://127.0.0.1:${server.address().port}/proxy/v1` };
}

function envFor(fixtureData, extra = {}) {
  return {
    ...process.env,
    IMAGE_PROVIDER: 'openai',
    IMAGE_OUTPUT_DIR: fixtureData.outputDir,
    IMAGE_LOG_FILE: join(fixtureData.outputDir, 'logs', 'image.log'),
    GROK_RESPONSE_FORMAT: 'b64_json',
    OPENAI_BASE_URL: fixtureData.baseURL,
    OPENAI_API_KEY: 'test-key',
    OPENAI_IMAGE_MODEL: 'test-image-model',
    OPENAI_IMAGE_OUTPUT_DIR: fixtureData.outputDir,
    OPENAI_IMAGE_TIMEOUT_SECONDS: '10',
    ...extra,
  };
}

test('switches to Grok protocol through environment variables', async context => {
  const data = await fixture(context);
  const result = await run(process.execPath, [script, '--prompt', 'draw', '--aspect-ratio', '16:9', '--resolution', '2k'], {
    env: envFor(data, {
      IMAGE_PROVIDER: 'grok',
      GROK_BASE_URL: data.baseURL,
      GROK_API_KEY: 'grok-test-key',
      GROK_IMAGE_MODEL: 'grok-imagine-image-2.0',
    }),
  });
  const output = JSON.parse(result.stdout);
  assert.deepEqual(data.requests[0].payload, {
    prompt: 'draw',
    model: 'grok-imagine-image-2.0',
    aspect_ratio: '16:9',
    resolution: '2k',
    response_format: 'b64_json',
  });
  assert.equal(data.requests[0].request.headers.authorization, 'Bearer grok-test-key');
  assert.equal(output.model, 'grok-imagine-image-2.0');
});

test('calls the configured OpenAI-compatible endpoint and saves the image', async context => {
  const data = await fixture(context);
  const logFile = join(data.outputDir, 'logs', 'image.log');
  const result = await run(process.execPath, [script, '--prompt', '画一只猫', '--size', '1024x1024'], { env: envFor(data, { OPENAI_IMAGE_LOG_FILE: logFile }) });
  const output = JSON.parse(result.stdout);
  assert.equal(data.requests[0].request.url, '/proxy/v1/images/generations');
  assert.equal(data.requests[0].request.headers.authorization, 'Bearer test-key');
  assert.deepEqual(data.requests[0].payload, { prompt: '画一只猫', model: 'test-image-model', size: '1024x1024' });
  assert.equal(output.model, 'test-image-model');
  assert.equal(output.created, 123);
  assert.equal(output.images[0].revised_prompt, 'revised');
  assert.equal(output.images[0].mime_type, 'image/png');
  assert.deepEqual(await readFile(output.images[0].file_path), Buffer.from(pngBase64, 'base64'));
  const log = await readFile(logFile, 'utf8');
  assert.match(log, /request_started/);
  assert.match(log, /response_received/);
  assert.match(log, /request_succeeded/);
  assert.doesNotMatch(log, /test-key/);
  assert.doesNotMatch(log, /画一只猫/);
});

test('supports JSON options without allowing endpoint or credential overrides', async context => {
  const data = await fixture(context);
  const result = await run(process.execPath, [script, '--prompt', 'draw', '--json', '{"n":1,"quality":"high"}'], { env: envFor(data) });
  assert.deepEqual(data.requests[0].payload, { n: 1, quality: 'high', prompt: 'draw', model: 'test-image-model' });
  assert.ok(JSON.parse(result.stdout).images[0].file_path);

  await assert.rejects(run(process.execPath, [script, '--prompt', 'draw', '--json', '{"api_key":"leak"}'], { env: envFor(data) }), /不能覆盖/);
  assert.equal(data.requests.length, 1);
});

test('returns URL metadata without downloading remote resources', async context => {
  const imageURL = 'https://images.example/generated.png?signature=temporary';
  const data = await fixture(context, (request, response) => response.end(JSON.stringify({ data: [{ url: imageURL }] })));
  const result = await run(process.execPath, [script, '--prompt', 'draw'], { env: envFor(data) });
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.images, [{ url: imageURL }]);
  assert.deepEqual(await readdir(data.outputDir), ['logs']);
});

test('redacts API keys and does not retry upstream errors', async context => {
  const data = await fixture(context, (request, response) => {
    response.statusCode = 429;
    response.end(JSON.stringify({ error: { message: 'invalid key test-key' } }));
  });
  await assert.rejects(run(process.execPath, [script, '--prompt', 'draw'], { env: envFor(data) }), error => {
    assert.match(error.stderr, /HTTP 429/);
    assert.match(error.stderr, /REDACTED/);
    assert.doesNotMatch(error.stderr, /test-key/);
    return true;
  });
  assert.equal(data.requests.length, 1);
});

test('fails without an API key and keeps stdout empty', async () => {
  await assert.rejects(run(process.execPath, [script, '--prompt', 'draw'], { env: { ...process.env, IMAGE_PROVIDER: 'grok', GROK_API_KEY: '', IMAGE_API_KEY: '' } }), error => {
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /GROK_API_KEY|IMAGE_API_KEY/);
    return true;
  });
});

for (const provider of ['openai', 'grok']) {
  test(provider + ' sends source bytes to edits and saves a separate image', async context => {
    const data = await fixture(context);
    const path = join(data.outputDir, '原 图.png');
    const source = Buffer.from(pngBase64, 'base64');
    await writeFile(path, source);
    const env = envFor(data, {
      IMAGE_PROVIDER: provider, GROK_API_KEY: 'test-key', GROK_BASE_URL: data.baseURL,
      OPENAI_BASE_URL: data.baseURL + '/images/generations/',
    });
    const result = await run(process.execPath, [script, '--image', path, '--prompt', '换背景'], { env });
    const [{ request, payload }] = data.requests;
    assert.equal(request.url, '/proxy/v1/images/edits');
    if (provider === 'openai') {
      assert.equal(payload.get('prompt'), '换背景');
      assert.equal(payload.get('image').type, 'image/png');
      assert.deepEqual(Buffer.from(await payload.get('image').arrayBuffer()), source);
    } else {
      assert.equal(payload.prompt, '换背景');
      assert.equal(payload.image.url, 'data:image/png;base64,' + pngBase64);
    }
    const saved = JSON.parse(result.stdout).images[0].file_path;
    assert.notEqual(saved, path);
    assert.deepEqual(await readFile(saved), source);
    assert.deepEqual(await readFile(path), source);
  });
}

test('bad source never falls back to generation', async context => {
  const data = await fixture(context);
  const path = join(data.outputDir, 'bad.png');
  const edit = () => run(process.execPath, [script, '--image', path, '--prompt', 'edit'], { env: envFor(data) });
  await assert.rejects(edit(), /找不到原图/);
  await writeFile(path, 'not an image');
  await assert.rejects(edit(), /PNG/);
  assert.equal(data.requests.length, 0);
});
