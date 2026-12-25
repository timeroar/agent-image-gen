<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/hero-dark.svg">
    <img src="docs/readme/hero-light.svg" width="900" alt="agent-image-gen">
  </picture>
  <br>
  <strong>Generate and edit images from your agent. Configure it in chat or in a local Web page.</strong>
</p>

<p align="center">
  <strong>English</strong> &nbsp; / &nbsp; <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/timeroar/agent-image-gen/releases/tag/v0.1.1"><img src="docs/readme/platform.svg" width="547" alt="agent-image-gen v0.1.1 · Node.js >= 20.6 · Zero dependencies · Agent Skills / Codex · MIT"></a>
</p>

<p align="center">
  <a href="#install"><img src="docs/readme/install-en.svg" height="40" alt="Install"></a>
  &nbsp;
  <a href="https://github.com/timeroar/agent-image-gen/releases/download/v0.1.1/agent-image-gen-0.1.1.zip"><img src="docs/readme/download-en.svg" height="40" alt="Download v0.1.1 ZIP"></a>
</p>

<p align="center">
  <a href="https://agent-image-gen.timeroar.com/en/">Website</a> · <a href="#features">Features</a> · <a href="#install">Install</a> · <a href="#configuration">Configuration</a> · <a href="#usage">Usage</a> · <a href="#security-boundaries-and-notes">Security</a> · <a href="#docs">Docs</a>
</p>

agent-image-gen is a zero-dependency image generation skill for AI Agents such as Codex. It generates images from text and edits supplied images through **Grok Imagine** or any **OpenAI-compatible** Images API, and it can be configured **directly in the chat** or through a **one-click temporary local Web page**, so you never have to edit `.env` by hand.

- Current version: `0.1.1`
- Release: [v0.1.1](https://github.com/timeroar/agent-image-gen/releases/tag/v0.1.1). Release packages are not signed.
- License: [MIT](LICENSE), Copyright (c) 2026 timeroar

## Features

The cards below are illustrations, not screenshots.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/readme/generate-en.svg" width="400" alt="Illustration: a prompt produces an image of a Shiba Inu in snowy mountains; the same image plus an edit prompt produces a seaside sunset version.">
      <h3>Text-to-image and image editing</h3>
      <p>Generate images from a prompt, or edit one PNG/JPEG/WebP source image, with Grok Imagine or OpenAI-compatible endpoints.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/readme/chat-en.svg" width="400" alt="Illustration: a chat request to configure an OpenAI-compatible API, followed by configure.mjs set, check, and status commands that show only the masked key.">
      <h3>Configure in the chat</h3>
      <p>Ask your agent to set up the provider. The configuration CLI offers <code>status</code>, <code>set</code>, <code>check</code> (alias <code>test</code>), <code>reset</code>, and <code>web</code>, and never prints plaintext keys.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/readme/web-en.svg" width="400" alt="Illustration: a browser window on 127.0.0.1 with provider choice, Base URL, a masked API Key field, model, timeout, and Cancel &amp; Exit and Save &amp; Exit buttons.">
      <h3>Temporary local Web page</h3>
      <p>One command opens a configuration page bound to <code>127.0.0.1</code> and protected by a random token. It exits after saving or cancelling.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/readme/safety-en.svg" width="400" alt="Illustration: a checklist of safety defaults and the Node.js built-in modules used instead of npm dependencies.">
      <h3>Safe defaults, zero dependencies</h3>
      <p>No redirects, no automatic retries of paid requests, API keys redacted from errors, response size limits, image signature checks, and restrictive file permissions. Only Node.js built-in modules are used.</p>
    </td>
  </tr>
</table>

## Install

Requirements:

- Node.js >= 20.6.0
- An API key for xAI Grok Imagine or an OpenAI-compatible image provider

Copy this repository (or the skill folder) into your agent's skills directory as `agent-image-gen`, for example:

```bash
# Codex example
git clone https://github.com/timeroar/agent-image-gen.git ~/.codex/skills/agent-image-gen
```

You can also install it with the Skills CLI, which works with Codex and other agents that support Agent Skills:

```bash
npx skills add timeroar/agent-image-gen
```

### Install as a Codex plugin

The repository is also a Codex plugin marketplace. Add the marketplace and install the plugin:

```bash
codex plugin marketplace add timeroar/agent-image-gen
codex plugin add agent-image-gen@timeroar
```

When installed as a plugin, Codex loads the skill from `.plugin/skills/agent-image-gen/`. That folder is a copy of the root `SKILL.md`, `scripts/`, `agents/`, and `config.example.env`, and configuration is stored in a `.env` file next to that copy of `SKILL.md`. `npm run check:repo` fails if the copy drifts from the root files.

### Release package

The [v0.1.1 release](https://github.com/timeroar/agent-image-gen/releases/tag/v0.1.1) provides [agent-image-gen-0.1.1.zip](https://github.com/timeroar/agent-image-gen/releases/download/v0.1.1/agent-image-gen-0.1.1.zip). Extract it and copy the contents of the `agent-image-gen-0.1.1/` folder into your agent's skills directory as `agent-image-gen`, or install it from the extracted folder with one of the methods above.

The package is unsigned. It includes `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md`. Compare the SHA-256 hash of your download with [SHA256SUMS](https://github.com/timeroar/agent-image-gen/releases/download/v0.1.1/SHA256SUMS).

Repository: <https://github.com/timeroar/agent-image-gen>. The skill is described by `SKILL.md`; `agents/openai.yaml` provides the display metadata.

## Configuration

All configuration is stored in `.env` next to `SKILL.md`. You do not need to create or edit it by hand.

> **Note about `node --`:** Node.js treats `--env-file` as one of its own options, even when it appears after the script name. Put `--` between `node` and the script (`node -- scripts/configure.mjs ...`) whenever you pass `--env-file`. The npm scripts already do this.

### Option 1: configure in the chat

Ask your agent to configure the skill. The agent checks the status and writes settings for you:

```bash
node -- scripts/configure.mjs status --json
node -- scripts/configure.mjs set --provider openai --openai-base-url https://api.example.com/v1 --openai-model gpt-image-2
node -- scripts/configure.mjs set --api-key-env MY_IMAGE_API_KEY
printf '%s' "$MY_IMAGE_API_KEY" | node -- scripts/configure.mjs set --api-key-stdin
node -- scripts/configure.mjs check
```

<details>
<summary><strong>Configuration CLI commands</strong></summary>

| Command | Description |
| --- | --- |
| `status [--json]` | Show provider, Base URL, model, response format, timeout, output directory, log file, `.env` path, and masked key status (for example `sk-...1234`). Never prints plaintext keys. |
| `set [options]` | Write or update settings. Options: `--provider`, `--base-url`, `--api-key`, `--api-key-stdin`, `--api-key-env <ENV_VAR>`, `--model`, `--grok-base-url`, `--grok-api-key`, `--grok-model`, `--grok-response-format`, `--openai-base-url`, `--openai-api-key`, `--openai-model`, `--timeout`, `--output-dir`, `--log-file`, `--env-file <path>`. Provider-specific key variants such as `--grok-api-key-stdin` and `--openai-api-key-env` are also accepted. |
| `check` / `test` | Offline validation of provider, key presence, URL syntax, model, timeout, and writability of output/log directories. Never generates images. `--live` additionally sends a `GET <base>/models` request to check reachability; it does not generate images. |
| `reset --keys` | Clear stored API keys. |
| `reset --unset <KEY>` | Remove a specific field. |
| `reset --all` | Restore the safe template defaults. |
| `web` | Launch the temporary local Web configuration page. |

</details>

Prefer `--api-key-env` or `--api-key-stdin`: a key passed with `--api-key <key>` may be stored in shell history. `set` preserves comments and unrelated keys, writes atomically, and sets `0600` permissions on POSIX.

### Option 2: one-click local Web configuration page

```bash
npm run config:web
# or
node scripts/configure.mjs web
```

The command prints a local URL containing a random access token and opens your default browser (use `--no-open` to only print it). Use the segmented control to switch between Grok Imagine and OpenAI-compatible. Only the selected provider’s settings are visible, and **Save & Exit** saves edits to both providers.

Set the Base URL, API key, model, Grok response format and timeout. Click **Browse** next to the output directory or log file to open the system dialog, or type the path manually if the dialog is unavailable. Saved keys are never displayed. Leave a key field blank to keep the existing key or select its checkbox to clear it.

The server exits when you click **Save & Exit** or **Cancel & Exit**, or after 10 minutes of inactivity (`--idle-timeout <seconds>`).

## Usage

Text-to-image:

```bash
node scripts/generate_image.mjs --prompt "一只戴着红围巾的柴犬，雪山背景，电影感摄影" --aspect-ratio "16:9"
```

Image editing:

```bash
node scripts/generate_image.mjs --image "/path/to/source.png" --prompt "把背景换成海边日落，保留人物和构图。"
```

The script prints JSON with the model and image metadata (saved `file_path`, or a temporary `url` when the provider returns URLs).

<details>
<summary><strong>Supported parameters</strong></summary>

| Parameter | Applies to | Description |
| --- | --- | --- |
| `--prompt <text>` | both | Required image prompt |
| `--image <path>` | both | Source image for editing |
| `--model <name>` | both | Override the configured model |
| `--n <1-10>` | both | Number of images |
| `--aspect-ratio`, `--resolution`, `--response-format <b64_json\|url>` | Grok | Grok Imagine parameters |
| `--size`, `--quality`, `--background`, `--output-format`, `--style`, `--moderation`, `--output-compression` | OpenAI | OpenAI Images parameters |
| `--json <object>` | both | Extra fields; cannot override prompt, model, key, or endpoint |

</details>

<details>
<summary><strong>Configuration variables</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `IMAGE_PROVIDER` | `grok` | `grok` or `openai` |
| `IMAGE_BASE_URL`, `IMAGE_API_KEY`, `IMAGE_MODEL` | empty | Common overrides for the selected provider |
| `IMAGE_TIMEOUT_SECONDS` | `300` | 1 to 3600 seconds |
| `IMAGE_OUTPUT_DIR` | `./output` | Where generated images are saved |
| `IMAGE_LOG_FILE` | `./logs/image-generation.log` | Request log (no keys or prompts) |
| `GROK_BASE_URL` | `https://api.x.ai/v1` | Grok Imagine Base URL |
| `GROK_API_KEY` | required for Grok | Grok API key |
| `GROK_IMAGE_MODEL` | `grok-imagine-image-2.0` | Grok model |
| `GROK_RESPONSE_FORMAT` | `b64_json` | `b64_json` or `url` |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible Base URL; for a custom relay use its address, e.g. `https://api.example.com/v1` |
| `OPENAI_API_KEY` | required for OpenAI | OpenAI-compatible API key |
| `OPENAI_IMAGE_MODEL` | `gpt-image-2` | OpenAI-compatible model |

See `config.example.env` for a template. Process environment variables take precedence over `.env`.

</details>

## Security boundaries and notes

- Never commit `.env`, and never paste API keys into issues, logs, or screenshots.
- Image generation calls paid third-party APIs. Failed requests are not retried automatically because the provider may already have charged them.
- Images returned as remote URLs are not downloaded automatically.
- The Web configuration page is reachable only from the local machine, requires the token from the printed URL, rejects unexpected `Host` and cross-origin requests, and shuts down by itself.
- Prompts and images are sent to the provider you configure; review that provider's terms and privacy policy.

## External services and programs (not bundled)

- xAI Grok Imagine API and OpenAI-compatible image APIs are called over HTTPS and are not bundled.
- The Web page uses the operating system's browser opener (`xdg-open`, `open`, or `cmd start`), which is not bundled.
- **Browse** uses PowerShell and Windows Forms on Windows, `osascript` on macOS, or `zenity` or `kdialog` on a Linux desktop.

See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Testing

```bash
npm test
npm run check:repo
```

`npm test` runs the generation, configuration CLI, and Web page tests against local mock servers with fake keys. `npm run check:repo` checks required files, syntax, formatting, forbidden brand terms, possible secrets, private paths, and email addresses, and that the plugin copy under `.plugin/skills/agent-image-gen/` matches the root skill files.

## License

Original code is licensed under the [MIT License](LICENSE), Copyright (c) 2026 timeroar. The project includes no third-party code. External APIs and operating-system tools are not bundled and keep their own terms.

## Docs

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [NOTICE](NOTICE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Skill instructions](SKILL.md)

<p align="center"><a href="https://github.com/timeroar/agent-image-gen">timeroar / agent-image-gen</a> · <a href="https://github.com/timeroar/agent-image-gen/releases">Releases</a> · <a href="README.zh-CN.md">简体中文</a></p>
