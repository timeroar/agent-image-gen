# Security Policy

## Supported versions

Security fixes are made on the default branch `main` (currently the 0.1.x development line). No stable release has been published yet.

## Reporting a vulnerability

Please report vulnerabilities privately through **GitHub Private Vulnerability Reporting**: on the repository page, open the **Security** tab and choose **Report a vulnerability**. Whether this feature is enabled on the public repository has **not been verified**, because the repository has not been created yet.

An additional private contact channel: **TBD** (to be designated by the project owner). No personal email address is published.

Please do **not** post vulnerability details, exploit samples, API keys, or sensitive logs in public issues, discussions, or pull requests.

## What to include

- The affected version or commit, Node.js version, and operating system
- A description of the issue and its impact
- Minimal steps to reproduce, using fake keys and local mock servers

Redact all secrets and personal data before sending a report: replace API keys with placeholders, and remove private paths and personal information from logs and screenshots.

## Security design notes

- API keys are stored only in the skill's `.env` file, written atomically with `0600` permissions on POSIX systems. Configuration commands print only masked key previews.
- The temporary Web configuration page binds to `127.0.0.1` only, requires a random per-session token, checks the `Host` and `Origin` headers, never sends stored keys to the browser, and exits after save, cancel, or idle timeout.
- Generation requests never follow redirects and are never retried automatically; upstream error messages are redacted.
