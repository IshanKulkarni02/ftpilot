# FTPilot — Security Review

**Date:** 2026-10-06
**Target:** `ftpilot` VS Code extension (this repo), commit `bd50247`, v0.1.0
**Reviewer tooling:** Strix MCP sandbox (white-box) + Trivy 0.73.0 (SCA / secret scan)
**Scope:** `src/**` (6,725 LOC, 23 files), `package.json` / `package-lock.json` dependency tree. White-box only — no live FTP target was exercised.

---

## Summary

| # | Severity | Finding | Status |
|---|----------|---------|--------|
| 1 | HIGH (contextual 6.5 / Medium) | `basic-ftp` 5.3.1 — CVE-2026-102990 ReDoS freezes the extension host | **Fixed** (upgraded to 6.2.2) |

One dependency vulnerability. No injectable application-level vulnerabilities were found: credential storage, the App Lock gate, webview rendering, TLS handling, local path handling, and command execution were each reviewed and held up. One design item was flagged for follow-up (confused-deputy on the agent scan trigger) and has since been hardened.

## Remediation applied — 2026-10-06

All items below were fixed in the working tree after the review:

1. **Finding 1 (CVE-2026-102990):** bumped `basic-ftp` `^5.0.4 → ^6.2.1` (resolves to 6.2.2). `src/ftpClient.ts` compiles unchanged against the 6.x API; `npm audit --omit=dev` reports 0 vulnerabilities.
2. **Scan-request confused deputy:** `ensureAuthorized()` now takes a `force` flag (`src/auth.ts`) that skips the timeout shortcut; the file-triggered `handleScanRequest` passes `force:true` (`src/extension.ts`), so a dropped `scan-request.json` always requires a fresh auth check and can no longer ride an open timeout window.
3. **CSP nonces:** both webviews now use `crypto.randomBytes(24)` instead of `Math.random()` (`src/panel.ts getNonce`, `src/dashboard.ts`).
4. **git branch option-injection:** `checkoutBranch` now rejects a `deployBranch` beginning with `-` (`src/git.ts`).

**Not changed (by design):** 3 `npm audit` advisories remain in `linkify-it`/`markdown-it`, pulled in only by the `@vscode/vsce` packaging CLI (devDependency). They are not shipped in the `.vsix` and cannot reach the extension runtime; `npm audit fix --force` would force a major downgrade/bump of the build tool, which isn't warranted for a dev-only DoS.

---

## Finding 1 — CVE-2026-102990: `basic-ftp` ReDoS / event-loop DoS

- **Package:** `basic-ftp` (npm)
- **Installed:** 5.3.1  **Fixed in:** 6.2.1
- **Manifest:** `package-lock.json` (direct dependency, declared `^5.0.4` in `package.json`)
- **CWE:** CWE-1333 (Inefficient Regular Expression Complexity)
- **Advisory CVSS (published):** 7.5 (CVSS 3.1 `A:H`) / GHSA 4.0 score 8.2 — GHSA-c475-qrg2-pj4r
- **Contextual CVSS:** `AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:N/A:H` = **6.5 (Medium)**

### What it is
Before 6.2.1, `Client.list()` can be forced into quadratic CPU time parsing a directory listing. The `RE_LINE` regex in `src/parseListUnix.ts` backtracks across adjacent variable-length owner/group fields when a long Unix-style line has a valid prefix but cannot satisfy the later size/date fields. `parseList()` selects the parser from the **last** non-blank line and applies it to **every** line — so a benign final line can select the Unix parser while an earlier crafted line blocks Node's event loop and freezes the process. Fixed upstream in commit `d0d9e07` (v6.2.1).

### Impact
A hostile FTP endpoint — a malicious/compromised server, or a man-in-the-middle on a **plain-FTP** connection — can hang the VS Code extension host the moment the user performs any server operation that lists a directory. No confidentiality or integrity impact; **availability only** (the extension stops responding until the process is killed).

### Reachability (reachable call path)
The vulnerable sink is `Client.list()` → `parseList` → `parseListUnix` `RE_LINE`. FTPilot calls `client.list()` directly and unguarded:

- `src/ftpClient.ts:106` — `client.list(...)` inside `listRemoteFiles()`
- `src/ftpClient.ts:136` — `client.list(...)` inside `listRemoteDirTree()`
- `src/ftpClient.ts:195` — `downloadDir()` → basic-ftp `downloadToDir`, which lists internally

Entry points (untrusted input = the remote server named by `config.host`):

| Entry | Path to sink |
|-------|--------------|
| `ftpilot.deploy` / `ftpilot.preview` (`extension.ts:307` / `:264`) | `runDeploy` → `deploy.ts:334` & `:483` `listRemoteFiles` → `ftpClient.ts:106` |
| `ftpilot.scanRemoteStructure` (`extension.ts:420`) and file-triggered `handleScanRequest` (`extension.ts:288`) | `scanServerStructure` (`extension.ts:49`) → `listRemoteDirTree` → `ftpClient.ts:136` |
| `ftpilot.backup` (`extension.ts:331`) | `runBackup` → `backup.ts:81` `downloadDir` → `downloadToDir` (lists internally) |

A single crafted listing on the first directory of the connection is enough to trigger it.

### Remediation
1. Upgrade `basic-ftp` to `>= 6.2.1`:
   ```bash
   npm i basic-ftp@^6.2.1 && npm run compile
   ```
2. `basic-ftp` 6.x is a **major** bump — re-verify the `Client.access` / `list` / `uploadFrom` / `downloadTo` / `downloadToDir` calls in `src/ftpClient.ts` behave as before.
3. Re-run `trivy fs --scanners vuln .` to confirm 0 findings.
4. Defense-in-depth: keep FTPS (`secure:true`, the default) and avoid `allowInvalidCert`, so a network MITM cannot substitute a crafted listing on the wire.

---

## Coverage — what was checked and held up

| Surface | Risk tested | Outcome | Basis |
|---------|-------------|---------|-------|
| `src/auth.ts` App Lock gate | Authorization bypass on sensitive actions | No issue | `ensureAuthorized()` enforced at entry of deploy/preview (`deploy.ts:199`), rollback (`:734`), backup (`backup.ts:26`), credential/secret changes and connect (`panel.ts:362/439/470/485/556`, `extension.ts:357/532`), scans (`extension.ts:106/437`). `timingSafeEqual` compare; biometrics fail closed. |
| `src/secrets.ts` credentials & env secrets | Insecure storage / leakage | No issue | Stored only via `context.secrets` (OS keychain). `getLoginStatus` returns a boolean, never the password. App password kept as salted scrypt hash. No secrets in config/logs/webview. |
| Webviews (`panel`/`dashboard`/`report`/`charts`) | XSS / HTML injection | Ruled out | CSP `default-src 'none'; script-src 'nonce-…'` blocks injected scripts and inline handlers. Nonce'd inline script interpolates only a boolean; config travels via `postMessage` and renders with `textContent`; `esc()` (`format.ts:3`) is correct. (Nonces were `Math.random()`-based in both webviews — a defense-in-depth nit, not exploitable as there is no HTML-injection sink into these documents — and have since been switched to `crypto.randomBytes`.) |
| `src/ftpClient.ts` TLS | Disabled cert validation / MITM | Ruled out | `rejectUnauthorized:false` only when `secure && allowInvalidCert` (`ftpClient.ts:20`); otherwise verified by default. `allowInvalidCert` is an explicit, documented opt-in. |
| Snapshot / rollback / backup local writes | Path traversal / zip-slip | Ruled out | `savedFile()` (`rollback.ts:50`) uses `rel` sourced only from the local manifest diff (`deploy.ts:481`, `diffTarget`), never from server listings. Server names are used only for `.has(rel)` membership. `downloadToDir` rejects any entry where `basename(name) !== name` (basic-ftp `Client.js:629`). |
| `build.ts` / `git.ts` / `auth.ts` `child_process` | Command / argument injection | No issue | `git` via `execFile` with argv array (no shell). `buildCommand` runs with `shell:true` but is the user's own config, executed only on an explicit, gated deploy (Workspace Trust territory); `detectBuildCommand` emits a fixed `npm run build` string. Biometric scripts interpolate only hardcoded `reason` strings. |
| `src/health.ts` health-check fetch | SSRF / `file:` / redirect abuse | No issue | Restricted to `http:`/`https:` (`validHealthUrl`); URL is the user's own config; response body not returned to any attacker. |
| `package-lock.json` dependency tree | Known CVEs | Reported | Trivy: 1 finding (Finding 1). No other CVEs in prod or dev tree. |
| Repo source + root | Hardcoded secrets | No issue | Trivy secret scan: clean. |

---

## Open item (needs follow-up, not a confirmed vulnerability)

**`scan-request.json` file-trigger — confused deputy.** A `FileSystemWatcher` on `**/.ftbdeploy/scan-request.json` (`extension.ts:287`) runs `handleScanRequest` on file creation, and activation re-checks the path (`extension.ts:299`). It does call `ensureAuthorized`, but within the default 15-minute auth-timeout window `withinTimeout()` returns `true` **without prompting**. So any process able to write that path (a malicious dependency `postinstall`, a cooperating task/extension) could silently make FTPilot connect to the server with stored credentials and enumerate folder names into `remote-tree.json`.

- Impact is limited: credentials never leave the extension host; only folder names land in a local, git-ignored file.
- It is partly by design (the feature exists so a coding agent with no command access can request a scan).
- **Resolved (2026-10-06):** `handleScanRequest` now forces a fresh auth check (`ensureAuthorized(..., force:true)`), so a file-triggered scan can no longer reuse an open timeout window.

## Minor nits (informational)

- CSP nonces in both webviews were `Math.random()`-based (`panel.ts getNonce`, `dashboard.ts:286`). Not exploitable here (no HTML-injection sink feeds these documents). **Resolved (2026-10-06):** both now use `crypto.randomBytes(24)`.
- `git.ts` passed `deployBranch` as an `execFile` argv element; a `-`-prefixed branch name would be read by `git` as an option. No shell-metacharacter risk. **Resolved (2026-10-06):** `checkoutBranch` now rejects branch names starting with `-`.

---

*Generated from a Strix white-box session + Trivy. No live FTP server was tested; dynamic confirmation of the ReDoS against a running extension host was not performed in this session.*
