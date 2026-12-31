# Toolkit Style Guide

How a sibling extension should look, feel and behave so it reads as part of the same toolkit as **FTPilot**. Written for whoever (human or coding agent) is building the next one. Everything here is taken from what FTPilot actually does; where FTPilot's code is the source of truth, the file is named.

Publisher: `IshanKulkarni`. Same publisher, same look, same safety habits.

---

## 1. The one-paragraph brief

Native-looking VS Code UI (it must be mistaken for a first-party extension like GitLens or Docker), dense and calm, no decoration. Nothing outward-facing (upload, delete, send, publish) happens on a single click: there is always a read-only confirmation screen first. Secrets never touch the webview or disk. Errors say what failed and how to fix it. Docs are short and live inside the extension.

## 2. Non-negotiables

| Rule | Why |
|---|---|
| Only `--vscode-*` theme variables. No hard-coded colors in UI chrome. | Works in every theme, including high contrast. |
| Codicons for every icon (`@vscode/codicons`). **No emojis, ever.** | Ishan's explicit requirement. |
| Controls 26px tall, 2px radius, 13px font, compact density. | Matches native density. |
| Secrets are entered only through `vscode.window.showInputBox({ password: true })` and stored in `context.secrets`. The webview only ever learns "is it set". | Passwords must never sit in DOM, drafts, logs or config. |
| Any action that changes a server, deletes data, or spends something goes through a read-only confirm screen with an explicit button. | No single-click side effects. |
| Never claim success you did not verify (see section 9). | Trust. |

## 3. Layout model

Two surfaces, one source of truth:

1. **Sidebar view** (Activity Bar container, webview): *read-only operations*. Connection summary, target/status cards, live progress card, action buttons. Compact.
2. **Editor tab** (same webview code, `in-editor` class): the full configuration form, `max-width: 760px`, centered.
3. Optional **live dashboard** view for power users (FTPilot calls it Geek Mode): off by default, hidden entirely when off, appears as a second view in the same container, with a full-screen pop-out to an editor tab.

Flow for anything consequential: **form -> read-only summary screen -> explicit Confirm -> action -> progress card -> result card (with Undo/rollback where possible)**.

Drafts of unsaved config persist in `workspaceState` (never secrets).

## 4. Visual system

Copy the CSS block from `src/panel.ts` (`const CSS = ...`) verbatim as the starting point. Key values:

```css
:root { --gap: 8px; --ctl-h: 26px;
        --border: var(--vscode-sideBar-border, var(--vscode-panel-border, rgba(128,128,128,0.2))); }
body { font-family: var(--vscode-font-family); font-size: 13px;
       color: var(--vscode-foreground); background: var(--vscode-sideBar-background); }
body.in-editor { background: var(--vscode-editor-background); }
```

- **Buttons**: primary = `--vscode-button-background/foreground`; `.secondary` = `--vscode-button-secondaryBackground/Foreground`; `.link` for inline text actions; `.icon` 22x22 borderless for toolbars. Height `var(--ctl-h)`, radius 2px.
- **Inputs/selects**: `--vscode-input-*` / `--vscode-dropdown-*`, focus ring `1px solid var(--vscode-focusBorder)`.
- **Section headers**: collapsible, 22px, `11px / 700 / uppercase / letter-spacing .04em`, `--vscode-sideBarSectionHeader-*`.
- **Cards**: 1px `--border`, 2px radius, `--vscode-editorWidget-background`.
- **Notices** (`warn | error | info | ok`): use `--vscode-inputValidation-*` backgrounds and borders; icon colored with `--vscode-editorWarning-foreground`, `--vscode-errorForeground`, `--vscode-testing-iconPassed`.
- **Muted text / hints**: `--vscode-descriptionForeground`, 12px, `line-height: 1.4`.
- **Key/value rows**: 16px icon, fixed-width key column, ellipsized value.
- Reuse the helpers instead of re-inventing: `ic()`, `iconBtn()`, `section()`, `notice()`, `confirmScreen()` in `src/panel.ts`.
- Security: strict CSP (`default-src 'none'`, nonce'd script, `font-src`/`style-src` = `webview.cspSource`), `localResourceRoots` limited to the codicon folder.

### Data-viz palette (charts, meters)

Use these four series slots, never ad-hoc colors. Light / dark:

| Slot | Light | Dark | Used for |
|---|---|---|---|
| `--s1` | `#2a78d6` | `#3987e5` | primary activity (upload) |
| `--s2` | `#eb6834` | `#d95926` | build |
| `--s3` | `#1baf7a` | `#199e70` | backup / snapshot |
| `--s4` | `#eda100` | `#c98500` | restore |

Status: `--warn #fab219`, `--crit #d03b3b`. Same activity keeps the same color everywhere (lanes, scatter, timeline). Charts are inline SVG with `viewBox` + `width="100%"` so they shrink into a narrow sidebar; grids use `minmax(min(420px, 100%), 1fr)` so they collapse instead of scrolling sideways.

## 5. Identity and naming

- **Display name**: one short word-ish brand (`FTPilot`). Commands are titled `Name: Verb Object`, e.g. `FTPilot: Roll Back a Deploy…`. Use `…` when a command opens a picker/prompt.
- **Command ids**: `<extid>.<camelCaseVerb>`. **Settings**: `<extid>.<camelCase>`. Internal-only commands hidden from the palette with `"when": "false"`.
- **Project folder in the user's repo**: a single dot-folder (FTPilot: `.ftbdeploy/`). Config is `config.json` with **no secrets** (safe to commit). Anything machine-specific or generated (manifest, reports, backups, rollback copies, scans) is written under it and **auto-added to `.gitignore`**.
- **Activity Bar icon**: VS Code masks it to one flat color using only the alpha channel. Ship a transparent silhouette PNG (`media/activitybar-icon-128.png`), not a colored logo. Extension icon (`media/icon.png`) is the full-color mark. Sibling extensions should share the same mark style (simple glyph, transparent background, same optical weight).
- **Versioning**: semver in `package.json`; `publisher` = `IshanKulkarni`; `repository`, `LICENSE` present before publishing.

## 6. Interaction and safety patterns

- **App Lock** (copy `src/auth.ts`): `ensureAuthorized(context, "Reason shown in the prompt")` before anything that uses a saved secret or changes a remote. Touch ID on macOS (LocalAuthentication through `osascript -l JavaScript`, no native module), Windows Hello (WinRT via PowerShell), app-password fallback stored only as a salted scrypt hash. Settings `requireAuth` (default **on**), `authMethod` (`auto | password`), `authTimeoutMinutes` (default 15, in-memory only). One QuickPick settings menu (`configureAppLock`) behind a shield icon in the view title bar; first-run prompt shown exactly once via a `globalState` flag.
  - Honest caveat: `context.secrets` is per-extension, so a sibling extension has its **own** app password unless you build a shared mechanism. Do not pretend they are linked.
  - Windows Hello path was never run on real Windows hardware; it fails closed to the password.
- **One operation at a time**: a module-level `running` flag; a second start shows "already running", never a race.
- **Cancel** is always available during long work and stops at the next safe point.
- **Undo**: before a destructive/overwriting operation, save what is needed to reverse it (FTPilot: rollback copy of overwritten server files, last 3 kept). Only the most recent operation is reversible, and the UI says so. If the undo data cannot be saved safely, **abort before changing anything**.
- **Never touch outside scope**: only delete what the tool itself created (tracked in a manifest). No directory wipes.
- **Encrypt by default**: default to the secure protocol variant; warn (do not block) on the insecure one; offer a bypass only after a diagnosed certificate problem.
- **Progress card** always shows: phase, current item, `N / M`, ETA, elapsed, and ends in a result card with Open Report / Open Log / Undo.
- **Reports and logs**: a self-contained HTML report (prints cleanly to PDF) and a `.log` per run.

## 7. Copy and tone

- Short, literal, matter-of-fact. No "Oops", no exclamation marks, no emoji.
- Errors: **what failed, likely cause, next action.** Example: `Login failed: wrong FTP username or password.`
- Buttons are verbs (`Deploy`, `Roll Back`, `Set Up App Lock`). Confirm buttons repeat the action, not "OK".
- Notification prompts offer at most two actions, the positive one first, and never nag: one-time prompts are guarded by a persisted flag.
- Help text lives in `media/HELP.md` (opened with the `?` title icon) as tables and short lists; each setting gets one line.

## 8. Repo and build conventions

```
src/                extension.ts (activate + command registration only), one module per concern
media/              icon.png, activitybar-icon-128.png, logo-full.png, HELP.md
scripts/            check-webview.js  (parses the webview script; compile fails on a syntax error)
docs/               this guide
.vscodeignore, LICENSE, README.md, CONTRIBUTING.md, .github/
```

- `npm run compile` = `tsc -p ./ && node scripts/check-webview.js`. The webview script lives in a TS template literal, and a stray `\"` silently breaks the whole panel, so the parse check is mandatory.
- Keep webview logic in one plain-JS string, message-passing only (`postMessage` both ways, typed unions `InMsg` / `OutMsg`).
- Dependencies stay minimal (FTPilot: `basic-ftp`, `archiver`, `@vscode/codicons`). Prefer platform/stdlib before adding a package.
- Package: `npm run package` (vsce), install locally with `code --install-extension <file>.vsix --force`. On this Mac the CLI is `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`.

## 9. Definition of done

A change is not done when it compiles. Before saying done:

1. `npm run compile` passes (types + webview parse).
2. Logic exercised against something real or a faithful fake (FTPilot used local FTP servers with simulated latency, connection caps and dropped uploads), plus mocked-`vscode` unit checks for pure logic.
3. UI actually looked at in a real VS Code window, at sidebar width and editor width, light and dark theme, including failure and empty states. (FTPilot's automated checks cannot see the real window, so say plainly when this was not done.)
4. Secrets grep: nothing sensitive in config, logs, drafts, or the webview.
5. `media/HELP.md` and README updated; risks and untested paths written down.

## 10. Checklist for the new extension

- [ ] Publisher `IshanKulkarni`, unique `name`, `LICENSE`, `repository`, icons (color + alpha silhouette)
- [ ] Activity Bar container with a read-only sidebar view and a config editor tab
- [ ] CSS copied from `panel.ts`, theme tokens only, codicons only
- [ ] Confirm screen before every outward-facing action
- [ ] Secrets via password input boxes and `context.secrets` only
- [ ] `auth.ts` copied and wired (`ensureAuthorized`), shield icon + first-run prompt
- [ ] Single-run lock, Cancel, undo data saved before changing anything
- [ ] `check-webview.js` in the compile script
- [ ] `HELP.md`, README, `.vscodeignore` (exclude `docs/`, `.github/`, `src/` from the package)
