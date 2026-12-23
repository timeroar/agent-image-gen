#!/usr/bin/env node
// Temporary local Web configuration page for agent-image-gen. Zero dependencies.
// Binds to 127.0.0.1 only, requires a random per-session token, never sends stored API keys to the browser,
// and exits after save, cancel, or idle timeout.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import {
  ConfigError, RESPONSE_FORMATS, TEMPLATE, applyEnvChanges, defaultEnvFile, fail, maskSecret,
  readEnvFile, resolveEffective, validateEnvEntry, writeEnvFileAtomic,
} from './config_lib.mjs';

const HELP = 'Usage: node scripts/configure_web.mjs [--no-open] [--idle-timeout <seconds>] [--env-file <path>] [--json-ready]\n';

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-open') options.noOpen = true;
    else if (arg === '--json-ready') options.jsonReady = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--idle-timeout' || arg === '--env-file') {
      const value = argv[++i];
      if (value === undefined) fail(arg + ' 缺少值。');
      options[arg === '--idle-timeout' ? 'idleTimeout' : 'envFile'] = value;
    } else if (arg.startsWith('--idle-timeout=')) options.idleTimeout = arg.slice(15);
    else if (arg.startsWith('--env-file=')) options.envFile = arg.slice(11);
    else fail('未知参数：' + arg);
  }
  return options;
}

let options;
try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
if (options.help) { process.stdout.write(HELP); process.exit(0); }
const envFile = options.envFile ? resolve(options.envFile) : defaultEnvFile;
const idleSeconds = options.idleTimeout === undefined ? 600 : Number(options.idleTimeout);
if (!Number.isFinite(idleSeconds) || idleSeconds <= 0 || idleSeconds > 86400) {
  console.error('--idle-timeout 必须是大于 0 且不超过 86400 的秒数。');
  process.exit(1);
}

const token = randomBytes(24).toString('hex');
const tokenDigest = createHash('sha256').update(token).digest();
function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 256) return false;
  return timingSafeEqual(createHash('sha256').update(candidate).digest(), tokenDigest);
}

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
};

function send(response, status, body, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { ...securityHeaders, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  response.end(body);
}
const sendJson = (response, status, data) => send(response, status, JSON.stringify(data), 'application/json; charset=utf-8');

let port = 0;
let closing = false;
let idleTimer = null;
function armIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => shutdown('idle-timeout', 0), idleSeconds * 1000);
}
function shutdown(reason, code) {
  if (closing) return;
  closing = true;
  clearTimeout(idleTimer);
  process.stdout.write('CONFIG_WEB_EXIT ' + reason + '\n');
  server.close(() => process.exit(code));
  server.closeIdleConnections?.();
  setTimeout(() => { server.closeAllConnections?.(); process.exit(code); }, 1500).unref();
}

async function currentState() {
  const file = await readEnvFile(envFile);
  const env = { ...file.values };
  const effective = resolveEffective(env);
  const keyInfo = name => {
    const value = file.values[name]?.trim();
    return { set: Boolean(value), masked: value ? maskSecret(value) : null };
  };
  const overridden = ['IMAGE_PROVIDER', 'IMAGE_API_KEY', 'GROK_API_KEY', 'OPENAI_API_KEY', 'IMAGE_BASE_URL', 'GROK_BASE_URL', 'OPENAI_BASE_URL']
    .filter(name => process.env[name] !== undefined && process.env[name] !== file.values[name]);
  return {
    env_file: envFile,
    env_file_exists: file.exists,
    provider: effective.provider,
    timeout_seconds: env.IMAGE_TIMEOUT_SECONDS?.trim() || env.OPENAI_IMAGE_TIMEOUT_SECONDS?.trim() || '300',
    output_dir: env.IMAGE_OUTPUT_DIR?.trim() || env.OPENAI_IMAGE_OUTPUT_DIR?.trim() || './output',
    log_file: env.IMAGE_LOG_FILE?.trim() || env.OPENAI_IMAGE_LOG_FILE?.trim() || './logs/image-generation.log',
    grok: {
      base_url: env.GROK_BASE_URL?.trim() || '', model: env.GROK_IMAGE_MODEL?.trim() || '',
      response_format: env.GROK_RESPONSE_FORMAT?.trim() || 'b64_json', api_key: keyInfo('GROK_API_KEY'),
    },
    openai: {
      base_url: env.OPENAI_BASE_URL?.trim() || '', model: env.OPENAI_IMAGE_MODEL?.trim() || '', api_key: keyInfo('OPENAI_API_KEY'),
    },
    common_api_key: keyInfo('IMAGE_API_KEY'),
    overridden_by_environment: overridden,
    response_formats: RESPONSE_FORMATS,
  };
}

function readBody(request, limit = 64 * 1024) {
  return new Promise((done, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new ConfigError('请求体过大。')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const FIELD_MAP = {
  provider: 'IMAGE_PROVIDER', timeout: 'IMAGE_TIMEOUT_SECONDS', output_dir: 'IMAGE_OUTPUT_DIR', log_file: 'IMAGE_LOG_FILE',
  grok_base_url: 'GROK_BASE_URL', grok_model: 'GROK_IMAGE_MODEL', grok_response_format: 'GROK_RESPONSE_FORMAT', grok_api_key: 'GROK_API_KEY',
  openai_base_url: 'OPENAI_BASE_URL', openai_model: 'OPENAI_IMAGE_MODEL', openai_api_key: 'OPENAI_API_KEY',
};
const CLEARABLE = { clear_grok_api_key: 'GROK_API_KEY', clear_openai_api_key: 'OPENAI_API_KEY' };

async function saveFromForm(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('请求格式无效。');
  for (const key of Object.keys(data)) {
    if (!(key in FIELD_MAP) && !(key in CLEARABLE) && key !== 'token') fail('未知字段。');
  }
  const updates = {};
  for (const [field, name] of Object.entries(FIELD_MAP)) {
    if (data[field] === undefined) continue;
    if (typeof data[field] !== 'string') fail('字段 ' + field + ' 必须是字符串。');
    if (name.endsWith('_API_KEY') && data[field].trim() === '') continue; // blank password field = keep existing key
    updates[name] = validateEnvEntry(name, data[field]);
  }
  for (const [field, name] of Object.entries(CLEARABLE)) {
    if (data[field] !== undefined && typeof data[field] !== 'boolean') fail('字段 ' + field + ' 必须是布尔值。');
    if (data[field] === true) updates[name] = '';
  }
  if ('IMAGE_TIMEOUT_SECONDS' in updates && updates.IMAGE_TIMEOUT_SECONDS === '') fail('超时时间不能为空。');
  const file = await readEnvFile(envFile);
  await writeEnvFileAtomic(envFile, applyEnvChanges(file.exists ? file.content : TEMPLATE, updates));
  return Object.keys(updates);
}

const PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-image-gen 配置 / Configuration</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#5b6475;--line:#d9dde5;--accent:#2563eb;--ok:#15803d;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a21;--fg:#e6e8ee;--muted:#9aa3b5;--line:#2a2f3a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:680px;margin:32px auto;padding:0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted);font-size:13px}
fieldset{border:1px solid var(--line);border-radius:10px;margin:16px 0;padding:12px 16px}legend{padding:0 6px;font-weight:600}
label{display:block;margin:10px 0 4px;font-weight:500}input[type=text],input[type=password],input[type=number],select{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
.row{display:flex;gap:16px;flex-wrap:wrap}.row>div{flex:1 1 220px}.radio{display:inline-flex;align-items:center;gap:6px;margin-right:16px;font-weight:500}
.check{display:flex;align-items:center;gap:6px;margin-top:6px;font-weight:400;font-size:13px}
.actions{display:flex;gap:12px;justify-content:flex-end;margin-top:20px}button{padding:9px 18px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;font:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}#msg{margin-top:14px;min-height:1.5em}#msg.ok{color:var(--ok)}#msg.bad{color:var(--bad)}
code{font-size:12px}
</style>
</head>
<body>
<main><div class="card">
<h1>agent-image-gen 配置 / Configuration</h1>
<div class="muted">此页面仅在本机 127.0.0.1 临时运行，保存或取消后自动退出。已保存的 API Key 不会显示在页面上。<br>This page runs temporarily on 127.0.0.1 only and exits after saving or cancelling. Saved API keys are never shown.</div>
<div class="muted">配置文件 / Config file: <code id="envfile"></code></div>
<div class="muted" id="envwarn"></div>
<form id="form" autocomplete="off" novalidate>
<fieldset><legend>服务商 / Provider</legend>
<label class="radio"><input type="radio" name="provider" value="grok"> Grok Imagine</label>
<label class="radio"><input type="radio" name="provider" value="openai"> OpenAI-compatible</label>
</fieldset>
<fieldset id="grok-fields"><legend>Grok Imagine</legend>
<label for="grok_base_url">Base URL</label><input type="text" id="grok_base_url" placeholder="https://api.x.ai/v1">
<label for="grok_api_key">API Key</label><input type="password" id="grok_api_key" autocomplete="new-password">
<div class="muted" id="grok_key_state"></div>
<label class="check"><input type="checkbox" id="clear_grok_api_key"> 清除已保存的 Key / Clear saved key</label>
<label for="grok_model">Model</label><input type="text" id="grok_model" placeholder="grok-imagine-image-2.0">
<label for="grok_response_format">Response Format</label><select id="grok_response_format"><option value="b64_json">b64_json</option><option value="url">url</option></select>
</fieldset>
<fieldset id="openai-fields"><legend>OpenAI-compatible</legend>
<label for="openai_base_url">Base URL</label><input type="text" id="openai_base_url" placeholder="https://api.openai.com/v1">
<div class="muted">自定义中转示例 / Custom relay example: https://api.example.com/v1</div>
<label for="openai_api_key">API Key</label><input type="password" id="openai_api_key" autocomplete="new-password">
<div class="muted" id="openai_key_state"></div>
<label class="check"><input type="checkbox" id="clear_openai_api_key"> 清除已保存的 Key / Clear saved key</label>
<label for="openai_model">Model</label><input type="text" id="openai_model" placeholder="gpt-image-2">
</fieldset>
<fieldset><legend>通用 / General</legend>
<div class="row">
<div><label for="timeout">超时（秒）/ Timeout (s)</label><input type="number" id="timeout" min="1" max="3600" step="1"></div>
<div><label for="output_dir">输出目录 / Output dir</label><input type="text" id="output_dir"></div>
</div>
<label for="log_file">日志文件 / Log file</label><input type="text" id="log_file">
</fieldset>
<div class="actions"><button type="button" id="cancel">取消并退出 / Cancel &amp; Exit</button><button type="submit" class="primary" id="save">保存并退出 / Save &amp; Exit</button></div>
<div id="msg" role="status"></div>
</form>
</div></main>
<script>
(function(){
var token=new URLSearchParams(location.search).get('token')||'';
var $=function(id){return document.getElementById(id)};
function msg(text,cls){var m=$('msg');m.textContent=text;m.className=cls||''}
function headers(extra){var h={'X-Config-Token':token};if(extra)h['Content-Type']=extra;return h}
function keyState(id,info){$(id).textContent=info.set?('已保存 / Saved: '+info.masked+'（留空则保持不变 / leave blank to keep）'):'未设置 / Not set'}
function provider(){var r=document.querySelector('input[name=provider]:checked');return r?r.value:'grok'}
function syncProvider(){var p=provider();$('grok-fields').style.opacity=p==='grok'?'1':'.6';$('openai-fields').style.opacity=p==='openai'?'1':'.6'}
function validUrl(v){if(!v)return true;try{var u=new URL(v);return (u.protocol==='http:'||u.protocol==='https:')&&!u.username&&!u.password&&!u.search&&!u.hash}catch(e){return false}}
fetch('/api/status',{headers:headers(),cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(s){
$('envfile').textContent=s.env_file+(s.env_file_exists?'':' (new)');
if(s.overridden_by_environment.length){$('envwarn').textContent='注意：以下变量被进程环境变量覆盖，.env 中的修改可能不生效 / Overridden by environment: '+s.overridden_by_environment.join(', ')}
var radios=document.querySelectorAll('input[name=provider]');for(var i=0;i<radios.length;i++){radios[i].checked=radios[i].value===s.provider;radios[i].addEventListener('change',syncProvider)}
$('grok_base_url').value=s.grok.base_url;$('grok_model').value=s.grok.model;$('grok_response_format').value=s.grok.response_format;
$('openai_base_url').value=s.openai.base_url;$('openai_model').value=s.openai.model;
$('timeout').value=s.timeout_seconds;$('output_dir').value=s.output_dir;$('log_file').value=s.log_file;
keyState('grok_key_state',s.grok.api_key);keyState('openai_key_state',s.openai.api_key);syncProvider();
}).catch(function(e){msg('无法加载配置 / Failed to load: '+e.message,'bad')});
function finish(text){msg(text,'ok');var f=$('form');for(var i=0;i<f.elements.length;i++)f.elements[i].disabled=true}
$('form').addEventListener('submit',function(ev){
ev.preventDefault();
var p=provider();
var body={provider:p,grok_base_url:$('grok_base_url').value.trim(),grok_model:$('grok_model').value.trim(),grok_response_format:$('grok_response_format').value,
grok_api_key:$('grok_api_key').value,clear_grok_api_key:$('clear_grok_api_key').checked,
openai_base_url:$('openai_base_url').value.trim(),openai_model:$('openai_model').value.trim(),openai_api_key:$('openai_api_key').value,clear_openai_api_key:$('clear_openai_api_key').checked,
timeout:$('timeout').value.trim(),output_dir:$('output_dir').value.trim(),log_file:$('log_file').value.trim()};
if(!validUrl(body.grok_base_url)||!validUrl(body.openai_base_url)){msg('Base URL 必须是有效的 http(s) 地址 / invalid Base URL','bad');return}
if(!/^\d+$/.test(body.timeout)||+body.timeout<1||+body.timeout>3600){msg('超时必须是 1-3600 的整数 / timeout must be 1-3600','bad');return}
if(!body.output_dir||!body.log_file){msg('输出目录和日志文件不能为空 / output dir and log file are required','bad');return}
msg('保存中… / Saving…');
fetch('/api/save',{method:'POST',headers:headers('application/json'),body:JSON.stringify(body),cache:'no-store'}).then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j}})}).then(function(res){
if(!res.ok){msg('保存失败 / Save failed: '+(res.j.error||''),'bad');return}
$('grok_api_key').value='';$('openai_api_key').value='';
finish('已保存，配置页已退出，可以关闭此标签页。/ Saved. The configuration server has exited; you may close this tab.');
}).catch(function(e){msg('保存失败 / Save failed: '+e.message,'bad')});
});
$('cancel').addEventListener('click',function(){
fetch('/api/cancel',{method:'POST',headers:headers('application/json'),body:'{}',cache:'no-store'}).then(function(){finish('已取消，配置页已退出。/ Cancelled. The configuration server has exited.')}).catch(function(){finish('配置页已退出。/ The configuration server has exited.')});
});
})();
<\/script>
</body>
</html>
`;

const server = createServer(async (request, response) => {
  try {
    const expectedHost = '127.0.0.1:' + port;
    if (request.headers.host !== expectedHost) return send(response, 403, 'Forbidden: invalid Host header.');
    const url = new URL(request.url, 'http://' + expectedHost);
    let bodyJson = null;
    if (request.method === 'POST') {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== 'http://' + expectedHost) return send(response, 403, 'Forbidden: cross-origin request.');
      const fetchSite = request.headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return send(response, 403, 'Forbidden: cross-site request.');
      if (origin === undefined && fetchSite === undefined) return send(response, 403, 'Forbidden: missing Origin.');
      const bodyText = await readBody(request);
      try { bodyJson = bodyText ? JSON.parse(bodyText) : {}; } catch { return sendJson(response, 400, { ok: false, error: '请求体不是有效 JSON。' }); }
    } else if (request.method !== 'GET' && request.method !== 'HEAD') {
      return send(response, 405, 'Method Not Allowed');
    }
    const headerToken = request.headers['x-config-token'];
    const queryToken = url.searchParams.get('token');
    const bodyToken = bodyJson && typeof bodyJson === 'object' ? bodyJson.token : undefined;
    const authorized = tokenMatches(typeof headerToken === 'string' ? headerToken : '') || tokenMatches(queryToken ?? '') || tokenMatches(bodyToken ?? '');
    if (!authorized) {
      return url.pathname.startsWith('/api/') ? sendJson(response, 401, { ok: false, error: 'Unauthorized' }) : send(response, 401, 'Unauthorized: missing or invalid token.');
    }
    armIdleTimer();

    if (request.method === 'GET' && url.pathname === '/') return send(response, 200, PAGE, 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/api/status') return sendJson(response, 200, await currentState());
    if (request.method === 'POST' && url.pathname === '/api/save') {
      let updated;
      try { updated = await saveFromForm(bodyJson); } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof ConfigError ? error.message : '保存失败。' });
      }
      sendJson(response, 200, { ok: true, updated });
      response.once('finish', () => setTimeout(() => shutdown('saved', 0), 50));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/cancel') {
      sendJson(response, 200, { ok: true, cancelled: true });
      response.once('finish', () => setTimeout(() => shutdown('cancelled', 0), 50));
      return;
    }
    return send(response, 404, 'Not Found');
  } catch (error) {
    if (!response.headersSent) sendJson(response, error instanceof ConfigError ? 413 : 500, { ok: false, error: error instanceof ConfigError ? error.message : '服务器错误。' });
    else response.end();
  }
});
server.on('clientError', (error, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });

function openBrowser(url) {
  const platform = process.platform;
  const [command, args] = platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  port = address.port;
  const url = 'http://127.0.0.1:' + port + '/?token=' + token;
  if (options.jsonReady) process.stdout.write('CONFIG_WEB_READY ' + JSON.stringify({ url, host: address.address, port, env_file: envFile }) + '\n');
  else process.stdout.write('配置页已启动（仅本机可访问，保存/取消或空闲 ' + idleSeconds + ' 秒后自动退出）：\n' + url + '\n');
  armIdleTimer();
  if (!options.noOpen) openBrowser(url);
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown('signal ' + signal, 0));
