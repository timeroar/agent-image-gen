# Third-Party Notices

agent-image-gen has **zero third-party runtime dependencies and zero development dependencies**. All scripts use only the Node.js standard library (`node:crypto`, `node:fs`, `node:http`, `node:child_process`, `node:path`, `node:url`, `node:test`, ...). There is no lock file and nothing is downloaded by `npm install`.

## External services (not bundled)

| Service | Used for | Bundled? | Terms |
| --- | --- | --- | --- |
| xAI Grok Imagine API | Text-to-image and image editing | No, called over HTTPS | Governed by xAI's own terms |
| OpenAI Images API and OpenAI-compatible endpoints | Text-to-image and image editing | No, called over HTTPS | Governed by the provider's own terms |

Users need their own API credentials for these services. The project does not include any credentials.

## External programs (not bundled)

| Program | Platform | Used for |
| --- | --- | --- |
| `xdg-open` | Linux / BSD | Open the temporary local Web configuration page in the default browser |
| `open` | macOS | Same |
| `cmd /c start` | Windows | Same |

If the opener is unavailable, the page URL is still printed and can be opened manually (`--no-open` disables opening).

## Runtime

Node.js (>= 20.6.0) is required and is not bundled. Node.js is distributed under the MIT license by the OpenJS Foundation.

## Assets

The project contains no third-party images, icons, fonts, or other assets. The Web configuration page uses system fonts only.
