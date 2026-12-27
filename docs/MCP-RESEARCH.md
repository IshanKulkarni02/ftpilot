# Research: FTPilot as an MCP server for cPanel

Date: 2026-10-04 · Status: research only, nothing implemented

## Verdict

Yes, and it's the right next move — but not as "a cPanel MCP server." That
space is already crowded with thin UAPI wrappers. The thing nobody has built
is **an MCP server that can actually ship a build**: build → diff → upload →
restart → health-check → roll back. FTPilot already has all of that as
Node/TypeScript modules; the MCP server is a new front door onto existing code,
not a new product.

## The two planes

FTPilot today only has one of these. The MCP version needs both.

| | Protocol | What it's for | Status in FTPilot |
|---|---|---|---|
| **Data plane** | FTP/FTPS (`basic-ftp`) | Bulk file transfer, Passenger restart-touch | Built, hardened (`deploy.ts`, `parallel.ts`, `rollback.ts`) |
| **Control plane** | cPanel UAPI over HTTPS:2083 | Create subdomain, DNS, SSL, Node.js app, cron, DB, read error logs, disk quota | **Not built** — this is the new work |

Keeping FTP for transfer is deliberate: UAPI's only write path for files is
`Fileman::upload_files`, one multipart HTTP request per file. For a few hundred
build artifacts that is strictly worse than a pooled FTP connection. See the
"zip trick" below for the one case where UAPI beats FTP.

## Verified facts (checked 2026-10-04)

**UAPI endpoint shape**
```
https://<host>:2083/execute/<Module>/<function>?param=value
```
Ports: 2082 (plain) / 2083 (TLS) for cPanel accounts; 2095/2096 for webmail.
Output JSON via `--output=json` on CLI; HTTP calls return JSON. Booleans are
`1`/`0`, never `true`/`false`. You cannot call UAPI functions through API 2's
call methods.

**Auth — API tokens, not passwords**
```bash
curl -H 'Authorization: cpanel USERNAME:APITOKEN' \
  'https://example.com:2083/execute/Email/add_pop?email=newuser&password=...'
```
Tokens are created in cPanel under **Security → Manage API Tokens**, or
programmatically via `Tokens::create_full_access`. The UI offers restricted
(scoped) and unrestricted tokens plus an optional expiry; cPanel's own docs page
on tokens does not document the scoping semantics, so **what a restricted token
can actually do must be tested empirically on the real host**.

**The host is reachable.** `https://urbanwebhost.in:2083/` and
`https://ftp.urbanwebhost.in:2083/` both answer HTTP 200 with a cPanel login
page, so port 2083 is open from this machine and UAPI is available in
principle. Whether this host lets the account mint API tokens is unverified —
some shared hosts hide that page.

**MCP protocol**: current revision is **2026-07-28** (status: Current).
Stateless core, Streamable HTTP with `Mcp-Method`/`Mcp-Name` headers, MCP
formalized as an OAuth 2.1 resource server, `server/discover` RPC, per-request
version negotiation via `io.modelcontextprotocol/protocolVersion`. Earlier
handshake-based revisions (`2025-11-25` and before) still need a compat path.
`@modelcontextprotocol/sdk` is at **1.32.0** on npm.

**VS Code MCP extension API**: `vscode.lm.registerMcpServerDefinitionProvider`
is stable as of **VS Code 1.101** (FTPilot currently targets `^1.85.0` — needs
an engines bump). Requires a matching `contributes.mcpServerDefinitionProviders`
entry in package.json; VS Code refuses to register an undeclared provider.
`resolveMcpServerDefinition` is the hook where credentials get injected — which
means **existing SecretStorage creds can be handed to the server at launch, with
no API token ever written to a config file**. That is a real differentiator over
every existing cPanel MCP server, all of which want a token in plaintext env.

## Prior art — and why it doesn't close the gap

No cPanel connector exists in Claude's official connector directory (Vercel,
Railway, Render, Control Plane, mittwald all do). Shared/cPanel hosting is the
unserved long tail. Community servers that exist:

| Server | Tools | Notes |
|---|---|---|
| `0xHayd3n/cPanel-MCP-Server` | 164 | Widest surface. TS, stdio, `CPANEL_API_TOKEN` env. UAPI + API2. Covers Passenger apps and Git deployment. |
| `ExpertVagabond/cpanel-mcp` | 47 | 36 UAPI + 11 WHM tools. TS/Python/Go. |
| `Catalin-code` / `ringo380/cpanel-mcp` | 27 | SSL, DNS, DB, email, FTP. |
| `aandersen2323/cpanel-mcp-server` | 16 | Files, DB, email, subdomains. |
| `ashrobertsdragon/cpanel-mcp` | few | Email accounts only. |

**What all of them are**: one MCP tool per UAPI function. A faithful remote
control for a hosting panel.

**What none of them are**: a deployer. None build from a git branch, none diff
against a manifest, none take a pre-upload snapshot, none can roll back, none
health-check the result, none know that uploading HTML last avoids serving a
half-updated site. FTPilot's existing `deploy.ts` / `parallel.ts` /
`rollback.ts` / `health.ts` / `manifest.ts` are exactly that missing layer, and
they're already tested against simulated-latency FTP servers.

## Three ways to ship it (do all three, in this order)

1. **stdio binary** — `npx ftpilot-mcp`, config block for Claude Code / Cursor /
   Claude Desktop / Copilot. Reads `.ftbdeploy/config.json` from `cwd`. Creds
   from env or OS keychain. This is the standalone product and needs no VS Code.
2. **VS Code provider** — `registerMcpServerDefinitionProvider` so the already-
   installed extension exposes the same server to Copilot agent mode with zero
   config, reusing SecretStorage. Cheap once (1) exists: ~30 lines plus the
   engines bump.
3. **Streamable HTTP + OAuth 2.1** (later, optional) — only if this ever becomes
   a hosted service for agencies managing many cPanel accounts. Skip for now;
   it's where all the auth complexity lives.

## Proposed tool surface

Split by blast radius. Read tools can run freely; write tools must be gated.

**Read (safe, no confirmation)**
- `ftpilot_status` — targets, last deploy, drift vs server, branch state
- `ftpilot_preview` — dry run: exact files that would upload/delete (wraps existing preview)
- `ftpilot_list_remote` — remote tree (wraps `scanRemoteStructure`)
- `cpanel_list_domains` / `cpanel_list_node_apps` / `cpanel_disk_usage`
- `cpanel_tail_error_log` — the highest-value read tool: lets an agent debug a 500 without SSH

**Write (confirmation required)**
- `ftpilot_deploy` — build + upload + restart + health check, returns the report
- `ftpilot_rollback` — restore the last snapshot
- `cpanel_create_subdomain`, `cpanel_create_node_app`, `cpanel_restart_node_app`
- `cpanel_request_ssl`, `cpanel_add_dns_record`, `cpanel_add_cron`

Start with the read tools plus `ftpilot_preview`. A read-only MCP server is
immediately useful, impossible to misuse, and ships in a day.

## Safety: the actually hard part

MCP means a model can trigger a deploy. The current App Lock (`src/auth.ts`,
Touch ID / Windows Hello / scrypt app password) was designed for a human
clicking a button, and its 15-minute auth window exists so humans aren't
re-prompted. An agent calling `ftpilot_deploy` inside that window would deploy
with no human in the loop.

Design rules:
- **Read/write split is structural**, not advisory. Write tools live behind one
  chokepoint function.
- **Every write tool uses MCP elicitation** (2026-07-28 spec) to surface the
  concrete diff — "12 files changed, 1 deleted, to /public_html" — and demand
  explicit approval. Not "do you want to deploy?" but a shown changeset.
- **App Lock still applies**, but an agent-initiated write should force a fresh
  prompt regardless of `authTimeoutMinutes`. New reason string ("agent requested
  deploy") so the biometric prompt says who's asking.
- **Target allowlist is config, never a tool parameter.** An agent must not be
  able to name an arbitrary `remoteDir`. This preserves the founding safety
  property: never touch folders outside the configured targets.
- **Scoped API token.** Mint the narrowest token the host allows, and document
  which UAPI functions each tool needs so users can scope it themselves.
- **UAPI output is untrusted input.** Error-log contents and file listings come
  back through the model; a 500-page stack trace could contain prompt-injection
  text. Mark these results as data explicitly.

## Side finding: the zip trick may fix the 200 ms/file mystery

Project memory records ~3 files/s against the real host versus 30–50 for
FileZilla, with measured RTT ≈ 28 ms — about 200 ms/file of unexplained
overhead, never diagnosed. UAPI offers a path that sidesteps per-file transfer
entirely:

1. `archiver` (already a dependency) zips the build output locally
2. one `Fileman::upload_files` multipart POST with `dir` + `file-1`
3. `Fileman::fileop` with `op=extract` to unpack server-side
   (fileop supports copy/move/extract/compress/chmod; compress supports zip,
   tar.gz, tar.bz2, tar, gz, bz2)

One HTTP request instead of N FTP transfers. For a Next.js static export with
hundreds of small files this could be an order of magnitude faster, and it's
testable the moment an API token exists. Caveats to measure: upload size limits,
whether extract is synchronous, and that this is all-or-nothing — it loses the
incremental manifest diff, so it belongs as a `transferMode: "archive"` option
beside the existing incremental mode, not as a replacement.

## Open questions (need real credentials to answer)

1. Does this host expose **Manage API Tokens** to the account at all?
2. Does a *restricted* token work for `Fileman::*`, or is unrestricted required?
3. Is there a UAPI surface for the CloudLinux Node.js Selector on this host, or
   is restart-touch over FTP still the only option? (Community servers claim
   Passenger tooling, but it depends on optional plugins being installed.)
4. Max upload size for `Fileman::upload_files`, and is `fileop op=extract`
   synchronous or queued?
5. Any UAPI rate limiting on this host.

## Recommended build order

| Step | Work | Estimate |
|---|---|---|
| 0 | Mint an API token on the real host; `curl` 3 read functions to confirm auth | 15 min, blocked on Ishan |
| 1 | `src/cpanel/uapi.ts` — typed UAPI client, token auth, error mapping | half a day |
| 2 | `src/mcp/server.ts` — stdio server, read-only tools, reusing `detect/config/manifest` | 1 day |
| 3 | Publish `ftpilot-mcp` bin + README config blocks for Claude Code/Cursor/Copilot | 2 hours |
| 4 | Write tools behind elicitation + App Lock chokepoint | 1 day |
| 5 | VS Code `registerMcpServerDefinitionProvider` + engines bump to `^1.101.0` | 2 hours |
| 6 | Measure the zip-and-extract path against the real host | half a day |

Step 0 is a hard blocker on everything else and needs Ishan.
