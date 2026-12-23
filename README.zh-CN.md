# agent-image-gen

[English](README.md) | [简体中文](README.zh-CN.md)

零依赖的 AI Agent（如 Codex）通用生图技能插件，支持通过 **Grok Imagine** 或任意 **OpenAI 兼容** 生图接口完成文生图与图改图。支持**在聊天内直接配置与校验**，以及**一键拉起临时本地 Web 配置页**，无需手工编辑 `.env` 文件。

- 当前版本：`0.1.0`（尚未发布）
- 发布产物：目前尚未公开发布。后续发布时，发布包与校验值文件将列在发布页；发布包不提供签名。
- 许可证：[MIT](LICENSE)，版权所有 (c) 2026 timeroar

## 功能特点

- 文生图与图改图（单张 PNG / JPEG / WebP 原图），支持 Grok Imagine 与 OpenAI 兼容协议。
- 聊天内配置命令行：`status`、`set`、`check`（别名 `test`）、`reset`、`web`。
- 临时本地 Web 配置页：仅监听 `127.0.0.1` 随机空闲端口，使用一次性随机访问 token 鉴权，保存或取消后自动退出，不常驻后台。
- 安全默认策略：不跟随重定向、不自动重试计费请求、上游错误信息脱敏 API Key、64 MiB 响应上限、图片魔数校验、配置文件与输出文件使用严格权限。
- 零第三方依赖，仅使用 Node.js 内置模块。

## 环境要求

- Node.js >= 20.6.0
- xAI Grok Imagine 或 OpenAI 兼容生图服务的 API Key

## 安装（Codex / AI Agent）

将本仓库（或技能目录）放到 Agent 的技能目录中并命名为 `agent-image-gen`，例如：

```bash
# Codex 示例
git clone https://github.com/timeroar/agent-image-gen.git ~/.codex/skills/agent-image-gen
```

也可以使用 Skills CLI 安装，适用于 Codex 以及其他支持 Agent Skills 的 Agent：

```bash
npx skills add timeroar/agent-image-gen
```

### 作为 Codex 插件安装

本仓库同时是一个 Codex 插件市场。添加市场并安装插件：

```bash
codex plugin marketplace add timeroar/agent-image-gen
codex plugin add agent-image-gen@timeroar
```

以插件方式安装时，Codex 从 `.plugin/skills/agent-image-gen/` 加载技能。该目录是根目录 `SKILL.md`、`scripts/`、`agents/` 和 `config.example.env` 的副本，配置保存在该副本 `SKILL.md` 同级的 `.env` 文件中。如果副本与根目录文件不一致，`npm run check:repo` 会报错。

仓库地址：<https://github.com/timeroar/agent-image-gen>。技能说明位于 `SKILL.md`，展示元数据位于 `agents/openai.yaml`。

## 配置方式

配置保存在与 `SKILL.md` 同级的 `.env` 文件中，无需手工创建或编辑。

> **关于 `node --` 的说明：** Node.js 会将 `--env-file` 视为自身选项（即使写在脚本名之后）。传入 `--env-file` 时，请在 `node` 与脚本之间加上 `--`（`node -- scripts/configure.mjs ...`）。npm 脚本已默认加上。

### 方式一：在聊天内直接配置

直接告诉 Agent 需要配置生图服务即可。Agent 会检查状态并写入配置：

```bash
node -- scripts/configure.mjs status --json
node -- scripts/configure.mjs set --provider openai --openai-base-url https://api.example.com/v1 --openai-model gpt-image-2
node -- scripts/configure.mjs set --api-key-env MY_IMAGE_API_KEY
printf '%s' "$MY_IMAGE_API_KEY" | node -- scripts/configure.mjs set --api-key-stdin
node -- scripts/configure.mjs check
```

| 命令 | 说明 |
| --- | --- |
| `status [--json]` | 查看服务商、Base URL、模型、返回格式、超时、输出目录、日志文件、`.env` 路径与脱敏后的密钥状态（如 `sk-...1234`），绝不输出明文密钥。 |
| `set [options]` | 写入或更新配置。支持 `--provider`、`--base-url`、`--api-key`、`--api-key-stdin`、`--api-key-env <ENV_VAR>`、`--model`、`--grok-base-url`、`--grok-api-key`、`--grok-model`、`--grok-response-format`、`--openai-base-url`、`--openai-api-key`、`--openai-model`、`--timeout`、`--output-dir`、`--log-file`、`--env-file <path>`，以及 `--grok-api-key-stdin`、`--openai-api-key-env` 等按服务商指定密钥的变体。 |
| `check` / `test` | 离线校验服务商、密钥是否存在、URL 格式、模型、超时及输出/日志目录可写性，绝不触发付费生图。加上 `--live` 会额外向 `GET <base>/models` 发起只读连通性探测，不生成图片。 |
| `reset --keys` | 清除已保存的 API Key。 |
| `reset --unset <KEY>` | 移除指定配置项。 |
| `reset --all` | 恢复为安全模板默认值。 |
| `web` | 启动临时本地 Web 配置页。 |

建议优先使用 `--api-key-env` 或 `--api-key-stdin`，避免密钥通过 `--api-key <key>` 留在 Shell 历史中。`set` 会保留原有注释和无关配置项，采用原子写入，并在 POSIX 系统上设为 `0600` 权限。

### 方式二：一键临时本地 Web 配置页

```bash
npm run config:web
# 或
node scripts/configure.mjs web
```

命令会在 `127.0.0.1` 随机空闲端口启动临时页面，打印带一次性随机 token 的本地链接并尝试打开默认浏览器（加 `--no-open` 可仅打印链接）。在页面中可切换 Grok Imagine / OpenAI 兼容协议，填写 Base URL、API Key、模型、Grok 返回格式、超时、输出目录与日志文件，点击「保存并退出」或「取消并退出」。已保存的密钥不会回传到浏览器；密钥框留空表示保持原密钥，勾选清除选项可删除已保存密钥。保存、取消或空闲 10 分钟（`--idle-timeout <秒>`）后服务自动优雅退出。

## 使用示例

文生图：

```bash
node scripts/generate_image.mjs --prompt "一只戴着红围巾的柴犬，雪山背景，电影感摄影" --aspect-ratio "16:9"
```

图改图：

```bash
node scripts/generate_image.mjs --image "/path/to/source.png" --prompt "把背景换成海边日落，保留人物和构图。"
```

脚本以 JSON 输出模型名与图片元数据（本地保存的 `file_path`，或服务商返回的临时 `url`）。

### 支持的参数

| 参数 | 适用协议 | 说明 |
| --- | --- | --- |
| `--prompt <text>` | 两者 | 必填，生图或改图提示词 |
| `--image <path>` | 两者 | 改图原图本地路径 |
| `--model <name>` | 两者 | 覆盖默认模型 |
| `--n <1-10>` | 两者 | 生成张数 |
| `--aspect-ratio`、`--resolution`、`--response-format <b64_json\|url>` | Grok | Grok Imagine 专用参数 |
| `--size`、`--quality`、`--background`、`--output-format`、`--style`、`--moderation`、`--output-compression` | OpenAI | OpenAI Images 专用参数 |
| `--json <object>` | 两者 | 附加字段；禁止覆盖 prompt、model、密钥或接口地址 |

### 配置变量一览

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IMAGE_PROVIDER` | `grok` | `grok` 或 `openai` |
| `IMAGE_BASE_URL`、`IMAGE_API_KEY`、`IMAGE_MODEL` | 空 | 当前服务商的通用覆盖项 |
| `IMAGE_TIMEOUT_SECONDS` | `300` | 超时秒数（1–3600） |
| `IMAGE_OUTPUT_DIR` | `./output` | 图片输出目录 |
| `IMAGE_LOG_FILE` | `./logs/image-generation.log` | 请求日志（不记录密钥与提示词） |
| `GROK_BASE_URL` | `https://api.x.ai/v1` | Grok Imagine 接口地址 |
| `GROK_API_KEY` | Grok 必填 | Grok API Key |
| `GROK_IMAGE_MODEL` | `grok-imagine-image-2.0` | Grok 默认模型 |
| `GROK_RESPONSE_FORMAT` | `b64_json` | `b64_json` 或 `url` |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI 兼容地址；自定义中转请填写中转地址，如 `https://api.example.com/v1` |
| `OPENAI_API_KEY` | OpenAI 必填 | OpenAI 兼容 API Key |
| `OPENAI_IMAGE_MODEL` | `gpt-image-2` | OpenAI 兼容默认模型 |

完整模板见 `config.example.env`。进程环境变量优先级高于 `.env`。

## 安全边界与注意事项

- 切勿提交 `.env`，切勿在 Issue、日志或截图中粘贴 API Key。
- 生图会调用付费外部接口；请求失败时脚本不会自动重试，避免重复计费。
- 接口返回远程 URL 时不会自动下载。
- 临时 Web 配置页仅限本机访问，校验随机 token、`Host` 与同源 `Origin`，且用完即退。
- 提示词与原图会发送至你配置的服务商，请留意对应服务商的使用条款与隐私政策。

## 外部调用但未捆绑的服务与程序

- xAI Grok Imagine API 与 OpenAI 兼容生图接口均通过 HTTPS 远程调用，未捆绑进本项目。
- Web 配置页使用操作系统自带的浏览器打开程序（`xdg-open`、`open` 或 `cmd start`），未捆绑。

详见 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 测试与检查

```bash
npm test
npm run check:repo
```

`npm test` 使用本地回环 mock 服务与假密钥测试生图/改图、CLI 配置与 Web 配置页。`npm run check:repo` 检查必备开源文件、语法、格式、禁止品牌词、疑似密钥、本机路径与邮箱，并检查 `.plugin/skills/agent-image-gen/` 下的插件副本与根目录技能文件一致。

## 参与贡献与安全

- [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## 许可证

本项目自有代码采用 [MIT 许可证](LICENSE)（Copyright (c) 2026 timeroar）。项目不含第三方源码与依赖；未捆绑的外部接口与系统工具各自适用其原有条款。
