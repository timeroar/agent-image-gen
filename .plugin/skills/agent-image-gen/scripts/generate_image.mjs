import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const maxResponseBytes = 64 * 1024 * 1024;

class ImageGenerationError extends Error {}

const skillDirectory = fileURLToPath(new URL('..', import.meta.url));

async function loadLocalEnv() {
  try {
    const content = await readFile(join(skillDirectory, '.env'), 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const separator = line.indexOf('=');
      if (separator <= 0) continue;
      const name = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (process.env[name] === undefined) process.env[name] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') fail(`读取 Skill 配置失败：${error.message}`);
  }
}

async function writeLog(logFile, event, details = {}) {
  try {
    await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
    await appendFile(logFile, `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`, { mode: 0o600 });
  } catch {
    // Logging must never turn a successful image request into a failed request.
  }
}

function fail(message) {
  throw new ImageGenerationError(message);
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) {
      fail(`无法识别参数：${argument}`);
    }
    const key = argument.slice(2).replaceAll('-', '_');
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      fail(`参数缺少值：${argument}`);
    }
    if (key === 'image' && options.image) fail('一次只能提供一张 --image 原图。');
    if (key === 'mask') fail('暂不支持 --mask，请在提示词中说明改动区域。');
    options[key] = value;
    index += 1;
  }
  if (!options.prompt?.trim()) {
    fail('必须提供 --prompt。');
  }
  return options;
}

function resolveImageURL(value, provider, editing) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    fail(`${provider.toUpperCase()}_BASE_URL 必须是有效的 HTTP(S) 地址。`);
  }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    fail(`${provider.toUpperCase()}_BASE_URL 仅支持 HTTP(S)，且不能包含用户名、密码、查询参数或片段。`);
  }
  const pathname = endpoint.pathname.replace(/\/+$/, '');
  const base = pathname.replace(/\/images\/(generations|edits)$/, '');
  endpoint.pathname = `${base || (pathname ? '' : '/v1')}/images/${editing ? 'edits' : 'generations'}`;
  return endpoint.toString();
}

function loadConfig(editing, env = process.env) {
  const provider = (env.IMAGE_PROVIDER?.trim().toLowerCase() || 'grok');
  if (!['grok', 'openai'].includes(provider)) {
    fail('IMAGE_PROVIDER 只支持 grok 或 openai。');
  }
  const prefix = provider.toUpperCase();
  const apiKey = (env[`${prefix}_API_KEY`] || env.IMAGE_API_KEY || (provider === 'openai' ? env.OPENAI_API_KEY : '')).trim();
  if (!apiKey || /[\r\n]/.test(apiKey)) {
    fail(`请通过 ${prefix}_API_KEY 或 IMAGE_API_KEY 配置有效的 API 密钥。`);
  }
  const timeoutValue = env.IMAGE_TIMEOUT_SECONDS?.trim() || env.OPENAI_IMAGE_TIMEOUT_SECONDS?.trim() || '300';
  const timeoutSeconds = Number(timeoutValue);
  if (!/^\d+$/.test(timeoutValue) || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
    fail('IMAGE_TIMEOUT_SECONDS 必须是 1 到 3600 之间的整数。');
  }
  const baseURL = env[`${prefix}_BASE_URL`]?.trim() || env.IMAGE_BASE_URL?.trim() || (provider === 'openai' ? env.OPENAI_BASE_URL?.trim() : '') || (provider === 'grok' ? 'https://api.x.ai/v1' : 'https://api.openai.com/v1');
  const model = env[`${prefix}_IMAGE_MODEL`]?.trim() || env.IMAGE_MODEL?.trim() || (provider === 'openai' ? env.OPENAI_IMAGE_MODEL?.trim() : '') || (provider === 'grok' ? 'grok-imagine-image-2.0' : 'gpt-image-2');
  return {
    provider,
    endpoint: resolveImageURL(baseURL, provider, editing),
    apiKey,
    model,
    defaultResponseFormat: provider === 'grok' ? (env.GROK_RESPONSE_FORMAT?.trim() || 'b64_json') : undefined,
    timeoutMs: timeoutSeconds * 1000,
    outputDir: resolve(env.IMAGE_OUTPUT_DIR?.trim() || env.OPENAI_IMAGE_OUTPUT_DIR?.trim() || './output'),
    logFile: resolve(env.IMAGE_LOG_FILE?.trim() || env.OPENAI_IMAGE_LOG_FILE?.trim() || './logs/image-generation.log'),
  };
}

function parseNumber(value, name, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    fail(`${name} 必须是 ${minimum} 到 ${maximum} 之间的整数。`);
  }
  return parsed;
}

function buildPayload(options, config) {
  let extra = {};
  if (options.json) {
    try {
      extra = JSON.parse(options.json);
    } catch {
      fail('--json 必须是有效 JSON 对象。');
    }
    if (!extra || Array.isArray(extra) || typeof extra !== 'object') {
      fail('--json 必须是 JSON 对象。');
    }
    const forbiddenKeys = Object.keys(extra).filter(key => /^(api[_-]?key|base[_-]?url|endpoint|url)$/i.test(key));
    if (forbiddenKeys.length > 0 || 'model' in extra || 'prompt' in extra) {
      fail('--json 不能覆盖 prompt、model、API key 或 endpoint。');
    }
  }
  if (Object.keys(extra).some(key => /^(images?|image_url|mask)(\[.*\])?$/i.test(key))) fail('请使用 --image 传入原图。');
  const payload = { ...extra, prompt: options.prompt.trim(), model: options.model?.trim() || config.model };
  const directFields = config.provider === 'grok'
    ? {
        aspect_ratio: options.aspect_ratio,
        resolution: options.resolution,
        response_format: options.response_format || config.defaultResponseFormat,
      }
    : {
        size: options.size,
        quality: options.quality,
        background: options.background,
        output_format: options.output_format,
        style: options.style,
        moderation: options.moderation,
      };
  for (const [key, value] of Object.entries(directFields)) {
    if (value !== undefined) payload[key] = value;
  }
  if (options.n !== undefined) payload.n = parseNumber(options.n, '--n', 1, 10);
  if (options.output_compression !== undefined) payload.output_compression = parseNumber(options.output_compression, '--output-compression', 0, 100);
  return payload;
}

async function readJSONResponse(response) {
  if (!response.body) fail('图片服务返回了空响应。');
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxResponseBytes) fail('图片服务响应超过 64 MiB，请减少图片数量或分辨率。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(`图片服务返回了非 JSON 响应（HTTP ${response.status}）。请检查接口地址。`);
  }
}

function decodeImage(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) fail('图片服务返回了无效的 Base64 图片。');
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) fail('图片服务返回了无效的 Base64 图片。');
  return identifyImage(buffer);
}

function identifyImage(buffer, source = '图片服务返回的图片') {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { buffer, mimeType: 'image/png', extension: 'png' };
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return { buffer, mimeType: 'image/jpeg', extension: 'jpeg' };
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { buffer, mimeType: 'image/webp', extension: 'webp' };
  fail(`${source}不是支持的 PNG、JPEG 或 WebP 格式。`);
}

async function buildRequest(provider, payload, path) {
  const json = data => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (!path) return json(payload);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) fail('找不到原图，请检查 --image 本地文件路径。');
  if (!info.size || info.size > 32 * 1024 * 1024) fail('原图不能为空或超过 32 MiB。');
  const buffer = await readFile(path).catch(() => fail('无法读取原图，请检查文件权限。'));
  const { mimeType, extension } = identifyImage(buffer, '原图');
  if (provider === 'grok') {
    const url = `data:${mimeType};base64,${buffer.toString('base64')}`;
    return json({ ...payload, image: { type: 'image_url', url } });
  }
  const body = new FormData();
  for (const [key, value] of Object.entries(payload)) {
    body.append(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  body.append('image', new Blob([buffer], { type: mimeType }), `source.${extension}`);
  return { headers: {}, body };
}

function parseImage(image) {
  if (!image || typeof image !== 'object') fail('图片服务返回了无效的图片条目。');
  const metadata = {};
  if (typeof image.revised_prompt === 'string') metadata.revised_prompt = image.revised_prompt;
  if (image.b64_json) return { ...decodeImage(image.b64_json), metadata };
  try {
    const imageURL = new URL(image.url);
    if (['http:', 'https:'].includes(imageURL.protocol) && !imageURL.username && !imageURL.password) return { metadata: { ...metadata, url: imageURL.toString() } };
  } catch {}
  fail('图片条目缺少有效的 b64_json 或 HTTP(S) url。');
}

function redactMessage(message, apiKey) {
  return typeof message === 'string' ? message.replaceAll(apiKey, '[REDACTED]').replace(/[\r\n\t]/g, ' ').slice(0, 500) : '请检查接口地址、密钥、模型及请求参数。';
}

async function generate(config, payload, requestId, path) {
  const { headers, body } = await buildRequest(config.provider, payload, path);
  const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
  let response;
  let result;
  const startedAt = Date.now();
  await writeLog(config.logFile, 'request_started', {
    request_id: requestId,
    endpoint: config.endpoint,
    model: payload.model,
    prompt_length: payload.prompt.length,
    parameters: Object.keys(payload).filter(key => !['prompt', 'model'].includes(key)),
  });
  try {
    response = await fetch(config.endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}`, ...headers, Accept: 'application/json' },
      body,
      redirect: 'error',
      signal: timeoutSignal,
    });
    await writeLog(config.logFile, 'response_received', {
      request_id: requestId,
      status: response.status,
      content_type: response.headers.get('content-type'),
      duration_ms: Date.now() - startedAt,
    });
    result = await readJSONResponse(response);
  } catch (error) {
    const message = timeoutSignal.aborted
      ? '图片生成请求超时；上游可能已开始计费，请勿自动重试。'
      : error instanceof ImageGenerationError
        ? error.message
        : '无法请求图片服务，请检查网络、TLS 证书和接口地址。接口不允许重定向。';
    await writeLog(config.logFile, 'request_failed', { request_id: requestId, duration_ms: Date.now() - startedAt, error: redactMessage(message, config.apiKey) });
    if (timeoutSignal.aborted) fail(message);
    if (error instanceof ImageGenerationError) throw error;
    fail(message);
  }
  if (!response.ok || result?.error) {
    const message = `图片服务返回错误（HTTP ${response.status}）：${redactMessage(result?.error?.message, config.apiKey)}`;
    await writeLog(config.logFile, 'upstream_error', { request_id: requestId, status: response.status, error: message });
    fail(message);
  }
  if (!Array.isArray(result?.data) || result.data.length === 0 || result.data.length > 10) fail('图片服务响应的 data 必须包含 1 到 10 张图片。');
  return { result, images: result.data.map(parseImage) };
}

async function saveImages(config, images) {
  const savedFiles = [];
  try {
    for (const image of images) {
      if (!image.buffer) continue;
      await mkdir(config.outputDir, { recursive: true, mode: 0o700 });
      const filePath = join(config.outputDir, `${randomUUID()}.${image.extension}`);
      await writeFile(filePath, image.buffer, { flag: 'wx', mode: 0o600 });
      savedFiles.push(filePath);
      image.metadata.file_path = filePath;
      image.metadata.mime_type = image.mimeType;
    }
  } catch {
    await Promise.all(savedFiles.map(filePath => unlink(filePath).catch(() => {})));
    fail('图片已生成，但保存失败。请检查输出目录权限；再次生成可能重复计费。');
  }
}

async function main() {
  await loadLocalEnv();
  const options = parseArguments(process.argv.slice(2));
  const config = loadConfig(Boolean(options.image));
  const requestId = randomUUID();
  const payload = buildPayload(options, config);
  const { result, images } = await generate(config, payload, requestId, options.image);
  await saveImages(config, images);
  const output = { model: payload.model, images: images.map(image => image.metadata) };
  if (Number.isFinite(result.created)) output.created = result.created;
  await writeLog(config.logFile, 'request_succeeded', { request_id: requestId, image_count: images.length, output_dir: config.outputDir });
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof ImageGenerationError ? error.message : '图片生成失败，请检查 Skill 配置。');
  process.exitCode = 1;
}
