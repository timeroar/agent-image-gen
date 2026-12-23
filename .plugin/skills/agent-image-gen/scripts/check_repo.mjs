#!/usr/bin/env node
// Repository hygiene check for agent-image-gen: required files, syntax, formatting,
// forbidden brand terms, secrets, private paths, personal emails, dependencies, and permissions.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const problems = [];
const required = [
  'LICENSE', 'NOTICE', 'README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md',
  'THIRD_PARTY_NOTICES.md', 'package.json', 'SKILL.md', 'config.example.env', 'agents/openai.yaml', '.gitignore',
  '.github/workflows/ci.yml', '.github/ISSUE_TEMPLATE/bug_report.md', '.github/ISSUE_TEMPLATE/feature_request.md',
  '.github/PULL_REQUEST_TEMPLATE.md', 'scripts/generate_image.mjs', 'scripts/configure.mjs', 'scripts/configure_web.mjs',
  'scripts/config_lib.mjs', 'test/generate_image.test.mjs', 'test/configure.test.mjs', 'test/configure_web.test.mjs',
];
const ignoredDirs = new Set(['.git', 'node_modules', 'output', 'logs']);

function walk(dir, list = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (!ignoredDirs.has(entry.name)) walk(path, list); }
    else if (entry.isFile()) list.push(path);
  }
  return list;
}

for (const file of required) {
  try { if (!statSync(join(root, file)).isFile()) problems.push('required path is not a file: ' + file); }
  catch { problems.push('missing required file: ' + file); }
}

const files = walk(root);
const textExt = new Set(['.md', '.mjs', '.js', '.json', '.yml', '.yaml', '.env', '.txt', '']);
const brand = new RegExp(['h', 'z', 'l'].join(''), 'i');
const brandDomain = new RegExp(['hang', 'zhale'].join(''), 'i');
const privatePath = /(\/workspace\/|\/home\/[a-z0-9_-]+\/|[A-Z]:\\Users\\)/;
const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxai-[A-Za-z0-9]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];
const allowedFake = /FAKE|TEST|EXAMPLE|PLACEHOLDER|NEWKEY|GROKKEY/i;

for (const path of files) {
  const rel = relative(root, path).split('\\').join('/');
  const base = rel.split('/').pop();
  if (base === '.env' || (base.startsWith('.env.') && base !== 'config.example.env')) problems.push('runtime env file present: ' + rel);
  if (/\.(log|png|jpe?g|webp)$/i.test(base) && !rel.startsWith('docs/')) problems.push('generated or log artifact present: ' + rel);
  const st = statSync(path);
  if (process.platform !== 'win32' && (st.mode & 0o044) !== 0o044) problems.push('file is not world/group readable (expected 0644/0755): ' + rel);
  if (!textExt.has(extname(base)) && base !== '.gitignore') continue;
  const text = readFileSync(path, 'utf8');
  if (brand.test(text) || brandDomain.test(text)) {
    text.split('\n').forEach((line, i) => { if (brand.test(line) || brandDomain.test(line)) problems.push('forbidden brand term at ' + rel + ':' + (i + 1)); });
  }
  if (privatePath.test(text)) problems.push('private/local path at ' + rel);
  for (const match of text.match(email) || []) {
    if (!/example\.(com|org|net)$/.test(match)) problems.push('email address at ' + rel);
  }
  for (const pattern of secretPatterns) {
    for (const match of text.match(pattern) || []) {
      if (!allowedFake.test(match)) problems.push('possible secret at ' + rel);
    }
  }
  if (/[ \t]+$/m.test(text)) problems.push('trailing whitespace at ' + rel);
  if (text.length && !text.endsWith('\n')) problems.push('missing final newline at ' + rel);
  if (base.endsWith('.mjs')) {
    try { execFileSync(process.execPath, ['--check', path], { stdio: 'pipe' }); }
    catch { problems.push('syntax error in ' + rel); }
  }
  if (base.endsWith('.json')) {
    try { JSON.parse(text); } catch { problems.push('invalid JSON in ' + rel); }
  }
}

// Plugin packaging: plugin.json, the repo marketplace, and the plugin copy of the skill
// under .plugin/skills/agent-image-gen must stay consistent with the root skill files.
const pluginSkillFiles = [
  'SKILL.md', 'config.example.env', 'agents/openai.yaml',
  'scripts/generate_image.mjs', 'scripts/configure.mjs', 'scripts/configure_web.mjs',
  'scripts/config_lib.mjs', 'scripts/check_repo.mjs',
];
for (const file of ['.plugin/plugin.json', '.agents/plugins/marketplace.json', ...pluginSkillFiles.map((f) => '.plugin/skills/agent-image-gen/' + f)]) {
  try { if (!statSync(join(root, file)).isFile()) problems.push('required path is not a file: ' + file); }
  catch { problems.push('missing required file: ' + file); }
}
try {
  const plugin = JSON.parse(readFileSync(join(root, '.plugin/plugin.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (plugin.name !== 'agent-image-gen') problems.push('.plugin/plugin.json name must be agent-image-gen');
  if (plugin.version !== pkg.version) problems.push('.plugin/plugin.json version must match package.json version');
  if (plugin.license !== 'MIT') problems.push('.plugin/plugin.json license must be MIT');
  const marketplace = JSON.parse(readFileSync(join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  const entry = (marketplace.plugins || []).find((item) => item.name === 'agent-image-gen');
  if (!marketplace.name) problems.push('.agents/plugins/marketplace.json must have a marketplace name');
  if (!entry) problems.push('.agents/plugins/marketplace.json must list agent-image-gen');
} catch (error) {
  problems.push('could not verify plugin manifests: ' + error.message);
}
for (const file of pluginSkillFiles) {
  try {
    const a = readFileSync(join(root, file));
    const b = readFileSync(join(root, '.plugin/skills/agent-image-gen', file));
    if (!a.equals(b)) problems.push('.plugin/skills/agent-image-gen/' + file + ' differs from ' + file + ' (keep the plugin copy in sync)');
  } catch { /* missing files are reported above */ }
}
try {
  const listed = walk(join(root, '.plugin/skills')).map((path) => relative(join(root, '.plugin/skills/agent-image-gen'), path).split('\\').join('/')).sort();
  const expected = [...pluginSkillFiles].sort();
  if (JSON.stringify(listed) !== JSON.stringify(expected)) problems.push('.plugin/skills/ must contain only .plugin/skills/agent-image-gen with the mirrored skill files');
} catch { problems.push('missing .plugin/skills/ directory'); }

try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'agent-image-gen') problems.push('package.json name must be agent-image-gen');
  if (pkg.license !== 'MIT') problems.push('package.json license must be MIT');
  if (Object.keys(pkg.dependencies || {}).length || Object.keys(pkg.devDependencies || {}).length) problems.push('package.json must declare zero dependencies');
  const license = readFileSync(join(root, 'LICENSE'), 'utf8');
  if (!license.includes('MIT License') || !license.includes('Copyright (c) 2026 timeroar')) problems.push('LICENSE must be MIT with "Copyright (c) 2026 timeroar"');
} catch (error) {
  problems.push('could not verify package.json / LICENSE: ' + error.message);
}

if (problems.length) {
  console.error('check:repo found ' + problems.length + ' problem(s):');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('check:repo passed (' + files.length + ' files checked).');
