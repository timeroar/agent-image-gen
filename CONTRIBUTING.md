# Contributing to agent-image-gen

Thank you for your interest in contributing! By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Language / 语言

- Issues, pull requests, commit messages, and release notes may be written in English or Chinese (中文).
- User-facing documentation is maintained in English ([README.md](README.md)) and Simplified Chinese ([README.zh-CN.md](README.zh-CN.md)). When behavior changes, update both files in the same pull request.

## Branches and pull requests

- The default branch is `main`.
- Create a short-lived branch from `main` for each change, and keep each pull request focused on one thing.
- Describe what changed and why, how you verified it, the results, and anything not covered (see the pull request template).
- Use the issue templates for bug reports and feature requests.

## Development and testing

Requirements: Node.js >= 20.6.0. The project has no npm dependencies, so no install step is needed.

Run the same checks as CI:

```bash
npm test
npm run check:repo
```

- Test only with temporary directories and mock servers. The test suite starts local mock HTTP servers on `127.0.0.1` and uses fake keys; never test against real user data or real paid endpoints.
- Use fake placeholder keys in examples and tests, never real API keys.
- If you change `SKILL.md`, `scripts/`, `agents/`, or `config.example.env`, copy the same change into `.plugin/skills/agent-image-gen/`, which is the copy Codex loads when the repository is installed as a plugin. `npm run check:repo` fails when the two differ.
- Keep the project zero-dependency. If a dependency is truly needed, explain why, review its license for compatibility with MIT, and update [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Do not submit

- Credentials, API keys, tokens, or `.env` files
- Private or local file paths
- Debug output, logs, generated images, or build artifacts
- User data or screenshots containing personal information
- Internal brand names or internal service addresses

## Attribution and licensing

- Keep accurate author attribution. If you port or adapt third-party code or assets, keep their source and license notices.
- By submitting an original contribution, you agree that it is licensed under the [MIT License](LICENSE) of this project.

## Security issues

Do not open public issues for security problems. Use the private channel described in [SECURITY.md](SECURITY.md).
