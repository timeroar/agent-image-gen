#!/usr/bin/env node
// Temporary local Web configuration page for agent-image-gen. Zero dependencies.
// Binds to 127.0.0.1 only, requires a random per-session token, never sends stored API keys to the browser,
// and exits after save, cancel, or idle timeout.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  ConfigError, RESPONSE_FORMATS, TEMPLATE, applyEnvChanges, defaultEnvFile, fail, maskSecret,
  hasControlChars, isSecretKey, readEnvFile, resolveEffective, validateEnvEntry, writeEnvFileAtomic,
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
let activePicker = null;
function armIdleTimer() {
  clearTimeout(idleTimer);
  if (closing || activePicker) return;
  idleTimer = setTimeout(() => shutdown('idle-timeout', 0), idleSeconds * 1000);
}
function shutdown(reason, code) {
  if (closing) return;
  closing = true;
  clearTimeout(idleTimer);
  activePicker?.abort();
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

// The scripts are constant. Paths travel only as environment variables or argv.
const WINDOWS_PICKER = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
if ($env:AIG_PICK_KIND -eq 'directory') {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.SelectedPath = $env:AIG_PICK_DIR
} else {
  $dialog = New-Object System.Windows.Forms.SaveFileDialog
  $dialog.InitialDirectory = $env:AIG_PICK_DIR
  $dialog.FileName = $env:AIG_PICK_NAME
  $dialog.OverwritePrompt = $false
}
try {
  if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 2 }
  if ($env:AIG_PICK_KIND -eq 'directory') { $dialog.SelectedPath } else { $dialog.FileName }
} finally { $dialog.Dispose() }
`;
const MAC_PICKER = `
on run argv
  set startFolder to (POSIX file (item 2 of argv)) as alias
  if item 1 of argv is "directory" then
    set selectionPath to choose folder default location startFolder
  else
    set selectionPath to choose file name default name (item 3 of argv) default location startFolder
  end if
  return POSIX path of selectionPath
end run
`;

async function pickerCommands(kind, current) {
  // Test stand-in: executable <kind> <current>, exit 0 with an absolute path or 1 to cancel.
  const override = process.env.AGENT_IMAGE_GEN_PICKER;
  if (override) return [{ command: override, args: [kind, current] }];
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return [];

  const candidate = resolve(current || '.');
  const isDir = async path => (await stat(path).catch(() => null))?.isDirectory();
  const isDirectory = await isDir(candidate);
  const parent = dirname(candidate);
  const dir = isDirectory ? candidate : (await isDir(parent) ? parent : process.cwd());
  const name = isDirectory ? 'image-generation.log' : basename(candidate);
  if (process.platform === 'win32') {
    return [{
      command: 'powershell.exe',
      args: ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(WINDOWS_PICKER, 'utf16le').toString('base64')],
      env: { AIG_PICK_KIND: kind, AIG_PICK_DIR: dir, AIG_PICK_NAME: name },
      cancelCode: 2,
    }];
  }
  if (process.platform === 'darwin') {
    return [{ command: '/usr/bin/osascript', args: ['-e', MAC_PICKER, kind, dir, name], cancelCode: -128 }];
  }
  if (process.platform === 'linux') {
    const folder = kind === 'directory';
    const initial = folder ? join(dir, sep) : join(dir, name);
    return [
      { command: 'zenity', args: ['--file-selection', folder ? '--directory' : '--save', '--filename=' + initial] },
      { command: 'kdialog', args: [folder ? '--getexistingdirectory' : '--getsavefilename', initial] },
    ];
  }
  return [];
}

const runFile = promisify(execFile);
async function pickPath(kind, current, signal) {
  if (typeof current !== 'string' || current.length > 4096 || hasControlChars(current)) current = '';
  const commands = await pickerCommands(kind, current);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (isSecretKey(key) || /CREDENTIAL/i.test(key)) delete env[key];
  for (const { command, args, env: extra, cancelCode = 1 } of commands) {
    if (signal.aborted) return { ok: true, cancelled: true };
    try {
      const { stdout } = await runFile(command, args, {
        env: { ...env, ...extra }, shell: false, windowsHide: true, maxBuffer: 32 * 1024, signal, killSignal: 'SIGKILL',
      });
      const path = stdout.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
      if (isAbsolute(path) && path.length <= 4096 && !hasControlChars(path)) return { ok: true, path };
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      const cancelled = cancelCode === -128 ? /\(-128\)/.test(error.stderr) : error.code === cancelCode;
      if (signal.aborted || cancelled) return { ok: true, cancelled: true };
    }
    break; // Do not expose command lines, output or diagnostics on failure.
  }
  return { ok: false, unavailable: true, error: '系统选择框不可用，请手动输入路径。/ System dialog unavailable. Enter the path manually.' };
}

const PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-image-gen 配置 / Configuration</title>
<style>
:root{color-scheme:light dark;--bg:#f5f7fb;--card:#fff;--fg:#1d2639;--muted:#56637a;--line:#cfd7e5;--track:#edf1f8;--accent:#245bdb;--focus:#1d4ed8;--ok:#15803d;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#191d27;--fg:#e6ebf5;--muted:#adb8ce;--line:#414c61;--track:#262e40;--focus:#94baff;--ok:#86efac;--bad:#fca5a5}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:712px;margin:24px auto;padding:0 12px;overflow-wrap:anywhere}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;box-shadow:0 8px 32px #162b5510}
h1{font-size:20px;margin:0 0 6px}
.muted{color:var(--muted);font-size:13px;margin-top:4px}
fieldset{min-width:0;border:0;margin:0;padding:0}
legend{padding:0;font-weight:650;margin-bottom:8px}
label{display:block;margin:12px 0 4px;font-weight:500}
input[type=text],input[type=password],input[type=number],select{width:100%;min-width:0;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:inherit;font:inherit}
input:focus-visible,select:focus-visible,button:focus-visible,.segments input:focus-visible+span{outline:2px solid var(--focus);outline-offset:2px}
.providers{margin-top:20px}
.segments{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;padding:4px;border-radius:12px;background:var(--track)}
.segments label{position:relative;margin:0;cursor:pointer}
.segments input,.sr-only{position:absolute;width:1px;height:1px;clip-path:inset(50%);overflow:hidden}
.segments span{display:flex;align-items:center;justify-content:center;height:100%;min-height:42px;padding:6px;text-align:center;font-weight:600;border-radius:9px;transition:background-color .16s,color .16s,box-shadow .16s}
.segments label:hover span,button:hover{background:var(--bg);border-color:var(--focus)}
.segments input:checked+span,button.primary{background:var(--accent);border-color:var(--accent);color:white;box-shadow:0 2px 5px #13377e33}
@media (prefers-reduced-motion:reduce){.segments span{transition:none}}
.row{display:flex;gap:0 16px;flex-wrap:wrap}
.row>div{min-width:0;flex:1 1 220px}
.check{display:flex;align-items:center;gap:6px;margin-top:6px;font-weight:400;font-size:13px}
.check input{margin:0;accent-color:var(--accent)}
.general{border-top:1px solid var(--line);margin-top:20px;padding-top:16px}
.settings{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px 16px;align-items:center}
.settings label{margin:0}
.path{display:flex;gap:8px;min-width:0}
.path button{flex:none;padding:8px 12px;color:var(--focus);font-size:14px}
.path button:disabled{cursor:wait;color:var(--muted)}
.actions{display:flex;gap:12px;justify-content:flex-end;margin-top:20px}
button{padding:9px 18px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;font:inherit;font-weight:500;cursor:pointer}
#msg:not(:empty){margin-top:14px}
#msg.ok{color:var(--ok)}#msg.bad{color:var(--bad)}
code{font-size:12px}
@media(max-width:560px){
  main{margin:12px auto}.card{padding:16px}
  .settings{grid-template-columns:minmax(0,1fr);gap:4px}
  .settings label:not(:first-child){margin-top:8px}
  .actions{flex-direction:column;gap:8px}
}
@media(max-width:380px){.segments span{font-size:13px;padding:6px 2px}.path button{font-size:13px;padding:8px}}
</style>
</head>
<body>
<main><div class="card">
<h1>agent-image-gen 配置 / Configuration</h1>
<div class="muted">此页面仅在本机 127.0.0.1 临时运行，保存或取消后自动退出。已保存的 API Key 不会显示在页面上。<br>This page runs temporarily on 127.0.0.1 only and exits after saving or cancelling. Saved API keys are never shown.</div>
<div class="muted">配置文件 / Config file: <code id="envfile"></code></div>
<div class="muted" id="envwarn"></div>
<form id="form" autocomplete="off" novalidate>
<fieldset class="providers"><legend>服务商 / Provider</legend>
<div class="segments">
<label><input type="radio" name="provider" value="grok" aria-controls="grok-fields"><span>Grok Imagine</span></label>
<label><input type="radio" name="provider" value="openai" aria-controls="openai-fields"><span>OpenAI-compatible</span></label>
</div>
</fieldset>
<fieldset id="grok-fields" hidden><legend class="sr-only">Grok Imagine</legend>
<label for="grok_base_url">Base URL</label><input type="text" id="grok_base_url" placeholder="https://api.x.ai/v1">
<label for="grok_api_key">API Key</label><input type="password" id="grok_api_key" aria-describedby="grok_key_state" autocomplete="new-password">
<div class="muted" id="grok_key_state"></div>
<label class="check"><input type="checkbox" id="clear_grok_api_key"> 清除已保存的 Key / Clear saved key</label>
<div class="row">
<div><label for="grok_model">Model</label><input type="text" id="grok_model" placeholder="grok-imagine-image-2.0"></div>
<div><label for="grok_response_format">Response Format</label><select id="grok_response_format"><option value="b64_json">b64_json</option><option value="url">url</option></select></div>
</div>
</fieldset>
<fieldset id="openai-fields" hidden><legend class="sr-only">OpenAI-compatible</legend>
<label for="openai_base_url">Base URL</label><input type="text" id="openai_base_url" placeholder="https://api.openai.com/v1">
<div class="muted">自定义中转示例 / Custom relay example: https://api.example.com/v1</div>
<label for="openai_api_key">API Key</label><input type="password" id="openai_api_key" aria-describedby="openai_key_state" autocomplete="new-password">
<div class="muted" id="openai_key_state"></div>
<label class="check"><input type="checkbox" id="clear_openai_api_key"> 清除已保存的 Key / Clear saved key</label>
<label for="openai_model">Model</label><input type="text" id="openai_model" placeholder="gpt-image-2">
</fieldset>
<div class="general">
<fieldset><legend>通用 / General</legend>
<div class="settings">
<label for="timeout">超时（秒）/ Timeout (s)</label><input type="number" id="timeout" min="1" max="3600" step="1">
<label for="output_dir">输出目录 / Output dir</label>
<div class="path"><input type="text" id="output_dir"><button type="button" id="pick_output_dir" aria-label="选择输出目录 / Browse output directory">选择 / Browse</button></div>
<label for="log_file">日志文件 / Log file</label>
<div class="path"><input type="text" id="log_file"><button type="button" id="pick_log_file" aria-label="选择日志文件 / Browse log file">选择 / Browse</button></div>
</div>
</fieldset>
</div>
<div class="actions"><button type="button" id="cancel">取消并退出 / Cancel &amp; Exit</button><button type="submit" class="primary" id="save">保存并退出 / Save &amp; Exit</button></div>
</form>
<div id="msg" role="status"></div>
</div></main>
<script>
(function(){
var token=new URLSearchParams(location.search).get('token')||'';
var $=function(id){return document.getElementById(id)};
function msg(text,cls){
  var m=$('msg');
  m.textContent=text;
  m.className=cls||'';
  if(cls)m.scrollIntoView?.({block:'nearest'});
}
function headers(extra){var h={'X-Config-Token':token};if(extra)h['Content-Type']=extra;return h}
function keyState(id,info){$(id).textContent=info.set?('已保存 / Saved: '+info.masked+'（留空则保持不变 / leave blank to keep）'):'未设置 / Not set'}
function provider(){var r=document.querySelector('input[name=provider]:checked');return r?r.value:'grok'}
function syncProvider(){
  var selected=provider();
  $('grok-fields').hidden=selected!=='grok';
  $('openai-fields').hidden=selected!=='openai';
}
// Native radios handle Tab, arrows and Space. Enter must not submit the form.
var radios=document.querySelectorAll('input[name=provider]');
for(var radio of radios){
  radio.addEventListener('change',syncProvider);
  radio.addEventListener('keydown',function(event){
    if(event.key==='Enter'){event.preventDefault();this.click()}
  });
}
function validUrl(v){if(!v)return true;try{var u=new URL(v);return (u.protocol==='http:'||u.protocol==='https:')&&!u.username&&!u.password&&!u.search&&!u.hash}catch(e){return false}}
fetch('/api/status',{headers:headers(),cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(s){
$('envfile').textContent=s.env_file+(s.env_file_exists?'':' (new)');
if(s.overridden_by_environment.length){$('envwarn').textContent='注意：以下变量被进程环境变量覆盖，.env 中的修改可能不生效 / Overridden by environment: '+s.overridden_by_environment.join(', ')}
for(var radio of radios)radio.checked=radio.value===(s.provider==='openai'?'openai':'grok');
$('grok_base_url').value=s.grok.base_url;$('grok_model').value=s.grok.model;$('grok_response_format').value=s.grok.response_format;
$('openai_base_url').value=s.openai.base_url;$('openai_model').value=s.openai.model;
$('timeout').value=s.timeout_seconds;$('output_dir').value=s.output_dir;$('log_file').value=s.log_file;
keyState('grok_key_state',s.grok.api_key);keyState('openai_key_state',s.openai.api_key);syncProvider();
}).catch(function(e){msg('无法加载配置 / Failed to load: '+e.message,'bad')});
function finish(text){$('form').inert=true;msg(text,'ok')}
async function browse(kind,id){
  if($('pick_output_dir').disabled||$('form').inert)return;
  var input=$(id);
  var fallback='选择失败，请手动输入路径。/ Could not select a path. Enter it manually.';
  $('pick_output_dir').disabled=$('pick_log_file').disabled=true;
  msg('请在系统对话框中选择路径… / Choose a path in the system dialog…');
  try{
    var response=await fetch('/api/pick',{
      method:'POST',headers:headers('application/json'),cache:'no-store',
      body:JSON.stringify({kind:kind,current:input.value})
    });
    var result=await response.json();
    if($('form').inert)return;
    if(result.unavailable){msg(result.error||fallback,'bad');return}
    if(!response.ok||!result.ok){msg(fallback,'bad');return}
    if(result.cancelled){msg('');return}
    if(typeof result.path!=='string'||!result.path){msg(fallback,'bad');return}
    input.value=result.path;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
    msg('');
  }catch{
    if(!$('form').inert)msg(fallback,'bad');
  }finally{
    $('pick_output_dir').disabled=$('pick_log_file').disabled=false;
  }
}
$('pick_output_dir').addEventListener('click',function(){browse('directory','output_dir')});
$('pick_log_file').addEventListener('click',function(){browse('file','log_file')});
$('form').addEventListener('submit',function(ev){
ev.preventDefault();
var p=provider();
var body={provider:p,grok_base_url:$('grok_base_url').value.trim(),grok_model:$('grok_model').value.trim(),grok_response_format:$('grok_response_format').value,
grok_api_key:$('grok_api_key').value,clear_grok_api_key:$('clear_grok_api_key').checked,
openai_base_url:$('openai_base_url').value.trim(),openai_model:$('openai_model').value.trim(),openai_api_key:$('openai_api_key').value,clear_openai_api_key:$('clear_openai_api_key').checked,
timeout:$('timeout').value.trim(),output_dir:$('output_dir').value.trim(),log_file:$('log_file').value.trim()};
var invalidProvider=!validUrl(body.grok_base_url)?'Grok Imagine':!validUrl(body.openai_base_url)?'OpenAI-compatible':'';
if(invalidProvider){msg(invalidProvider+' Base URL 必须是有效的 http(s) 地址 / invalid Base URL','bad');return}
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
</script>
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
    if (request.method === 'POST' && url.pathname === '/api/pick') {
      const kind = bodyJson?.kind;
      if (kind !== 'directory' && kind !== 'file') return sendJson(response, 400, { ok: false, error: 'Invalid picker kind.' });
      if (activePicker || closing) return sendJson(response, 409, { ok: false, error: '已有选择框打开。/ A dialog is already open.' });
      const picker = new AbortController();
      activePicker = picker;
      clearTimeout(idleTimer);
      const abort = () => picker.abort();
      response.once('close', abort);
      try {
        const result = await pickPath(kind, bodyJson.current, picker.signal);
        if (closing) response.setHeader('Connection', 'close');
        if (!response.destroyed) sendJson(response, 200, result);
      } finally {
        response.off('close', abort);
        activePicker = null;
        armIdleTimer();
      }
      return;
    }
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

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => shutdown('signal ' + signal, 0));
process.on('exit', () => activePicker?.abort());
