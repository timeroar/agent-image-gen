---
name: agent-image-gen
description: Generate or edit images with Grok Imagine or OpenAI-compatible APIs, and configure the provider directly in chat or through a temporary local Web page. Use for 文生图、图改图、图生图、修图、换背景、风格转换, edits to a supplied image, and 配置/设置 API Key. Excludes video.
---

# Agent Image Generation (agent-image-gen)

Use the bundled script `scripts/generate_image.mjs` instead of writing ad-hoc HTTP requests. Use `scripts/configure.mjs` to inspect, write, validate, or reset the configuration. All scripts are zero-dependency Node.js (>= 20.6).

## Workflow

1. Clarify only the image details that materially affect the result: subject, style, composition, aspect ratio, quality, and quantity.
2. Check the configuration **without revealing secrets**:

   ```bash
   node -- scripts/configure.mjs status --json
   ```

   (The `--` after `node` stops Node.js from interpreting the `--env-file` option itself; it is harmless for other commands.) If `configured` is `false`, or the user asks to configure, set up, or change the provider/API key, configure it first (see "Configuration in chat" below). Do not ask the user to edit `.env` by hand.
3. Translate the request into one concise, descriptive prompt. Preserve user-provided text exactly when they request text inside the image, but mention that image-model text rendering can be imperfect.
4. Run the generation script from this skill directory. Start with one image unless the user asks for more.
5. Return the generated absolute file path(s), the selected model, and any revised prompt. If the upstream returns a temporary URL instead of Base64, return the URL without downloading it.

## Configuration in chat

Never print, echo, log, or repeat a plaintext API key. Never paste a key into command arguments when it can be avoided: command lines may end up in shell history or logs. Prefer, in this order:

1. the temporary local Web page (the user types the key into a password field);
2. `--api-key-stdin` or `--api-key-env <ENV_VAR>`;
3. `--api-key <key>` only if the user explicitly chooses it.

When showing status, only relay the masked values (for example `sk-...1234` or `[set]`).

### Option A: configure directly in chat

Ask the user which provider to use (`grok` or `openai`), the Base URL if it is not the default, and the model if it is not the default. Then write the settings and validate them:

```bash
node -- scripts/configure.mjs set --provider openai --openai-base-url https://api.example.com/v1 --openai-model gpt-image-2
printf '%s' "$MY_IMAGE_API_KEY" | node -- scripts/configure.mjs set --api-key-stdin
node -- scripts/configure.mjs set --api-key-env MY_IMAGE_API_KEY
node -- scripts/configure.mjs check
```

`--api-key-stdin` / `--api-key-env` store the key for the currently selected provider (`GROK_API_KEY` or `OPENAI_API_KEY`). Use `--grok-api-key-stdin` / `--openai-api-key-env <ENV_VAR>` to target a provider explicitly. Other `set` options: `--base-url`, `--model`, `--grok-base-url`, `--grok-model`, `--grok-response-format <b64_json|url>`, `--openai-base-url`, `--openai-model`, `--timeout <seconds>`, `--output-dir`, `--log-file`, `--env-file <path>`. `set` keeps existing comments and unrelated keys, writes atomically, and sets file permissions to `0600` on POSIX.

Other commands:

```bash
node -- scripts/configure.mjs status            # human-readable, masked
node -- scripts/configure.mjs check            # offline validation, never generates images
node -- scripts/configure.mjs check --live     # additionally probes GET <base>/models (no image generation)
node -- scripts/configure.mjs reset --keys     # clear stored API keys
node -- scripts/configure.mjs reset --unset IMAGE_MODEL
node -- scripts/configure.mjs reset --all      # restore safe template defaults
```

`test` is an alias of `check`. Only run `check --live` when the user agrees; it sends the key to the configured endpoint's model list.

### Option B: one-click temporary local Web configuration page

```bash
node scripts/configure.mjs web
```

This starts a temporary server on `127.0.0.1` at a random free port, prints a local URL containing a random one-time access token, and opens the default browser (add `--no-open` to only print the URL). The user picks Grok Imagine or OpenAI-compatible, fills in Base URL, API Key, model, response format, timeout, output directory, and log file, then clicks "Save & Exit" or "Cancel & Exit". Saved keys are never sent back to the browser; leaving a key field blank keeps the existing key, and a checkbox clears a saved key. The server exits right after saving or cancelling, and after 10 minutes of inactivity (`--idle-timeout <seconds>`). Afterwards run `node -- scripts/configure.mjs check` and report the masked status.

The segmented control shows only the selected provider's settings. Saving keeps edits to both providers. Use **Browse** to choose the output directory and log file in system dialogs, or enter paths manually if dialogs are unavailable.

If the environment cannot open a browser or bind a local port (for example a remote sandbox), fall back to Option A.

## Command

```bash
node scripts/generate_image.mjs --prompt "<image prompt>"
```

## Image editing

For an edit, use the local path of the user-supplied image (absolute path preferred). If unavailable, ask for the source. Describe both the requested changes and what must stay the same. Never substitute text-only generation for a failed edit.

```bash
node scripts/generate_image.mjs --image "/path/to/source.png" --prompt "把背景换成海边日落，保留人物五官、服装、姿势和构图。"
```

`--image` sends one PNG, JPEG or WebP (up to 32 MiB) to the configured provider's `/images/edits` endpoint. OpenAI uses multipart form data; Grok uses a JSON data URI. The provider and model must support editing. Results are saved separately. No masks or multiple inputs. Without `--image`, the script uses `/images/generations`.

## Optional arguments

- `--model <name>` overrides the configured model.
- `--size <value>`, `--quality <value>`, `--n <1-10>` pass supported OpenAI Images parameters.
- For Grok, use `--aspect-ratio <value>`, `--resolution <value>`, `--n <1-10>`, and `--response-format <b64_json|url>`.
- `--background <transparent|opaque|auto>` and `--output-format <png|jpeg|webp>` pass GPT image parameters.
- `--style <vivid|natural>`, `--moderation <low|auto>`, and `--output-compression <0-100>` are forwarded only when supplied.
- `--json <object>` supplies additional OpenAI-compatible fields. It must not contain `model`, `prompt`, `api_key`, `base_url`, or URL-like override fields; explicit CLI arguments win.

## Configuration reference

The scripts read these variables from the process environment or the installed skill's `.env` (process environment wins):

- `IMAGE_PROVIDER`: `grok` (default) or `openai`.
- `IMAGE_BASE_URL`, `IMAGE_API_KEY`, `IMAGE_MODEL`: optional common overrides for the selected provider.
- `IMAGE_TIMEOUT_SECONDS`, `IMAGE_OUTPUT_DIR`, `IMAGE_LOG_FILE`: optional common overrides.
- `GROK_BASE_URL`, `GROK_API_KEY`, `GROK_IMAGE_MODEL`: Grok-specific settings; defaults are `https://api.x.ai/v1`, required key, and `grok-imagine-image-2.0`.
- `GROK_RESPONSE_FORMAT`: defaults to `b64_json`; set `url` to receive a temporary URL without downloading it.
- `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_IMAGE_MODEL`: OpenAI-compatible settings; defaults are `https://api.openai.com/v1`, required key, and `gpt-image-2`. For a custom OpenAI-compatible relay, use that relay's address, for example `https://api.example.com/v1`.

Provider-specific fields are sent only for the selected protocol: Grok uses `aspect_ratio`, `resolution`, and `response_format`; OpenAI uses `size`, `quality`, `background`, `output_format`, `style`, and `moderation`. The script never follows redirects, never retries a paid request, redacts the API key from upstream errors, limits responses to 64 MiB, validates PNG/JPEG/WebP signatures, and writes files with restrictive permissions where the host supports them.

## Boundaries

- This skill is a local workflow, not an MCP server. Do not create MCP registrations or a long-running server for a normal image request. The Web configuration page is temporary and exits by itself.
- Never reveal plaintext API keys in chat, logs, or command output.
- Do not download images returned as remote URLs unless the user explicitly asks for a separate download task.
- Do not invent a successful result. If generation fails, report the actionable error and stop; never retry automatically because the upstream may already have charged the request.
- Keep generated files in the configured output directory and do not commit them unless the user explicitly requests that.

If a generation fails, inspect `IMAGE_LOG_FILE` first. The script also loads the Skill-adjacent `.env` automatically, so it works even when Codex invokes it from a different working directory. See `scripts/generate_image.mjs` for the deterministic implementation and `config.example.env` for a safe configuration template.

## Grok example

With `IMAGE_PROVIDER=grok`, the default model is `grok-imagine-image-2.0` and the script requests Base64 output:

```bash
node scripts/generate_image.mjs --prompt "一只戴着红围巾的柴犬，雪山背景，电影感摄影" --aspect-ratio "16:9" --resolution "2k"
```

Equivalent JSON request shape sent to the Grok-compatible endpoint:

```json
{
  "model": "grok-imagine-image-2.0",
  "prompt": "一只戴着红围巾的柴犬，雪山背景，电影感摄影",
  "n": 1,
  "aspect_ratio": "16:9",
  "resolution": "2k",
  "response_format": "b64_json"
}
```

To switch to the OpenAI-compatible path, run `node -- scripts/configure.mjs set --provider openai` and configure the `OPENAI_*` variables.
