import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { runDeploy, cancelDeploy, runRollback } from "./deploy";
import { listSnapshots, rollbackableId } from "./rollback";
import { DeployState } from "./progress";
import { Dashboard } from "./dashboard";
import { Metrics } from "./metrics";
import { runBackup } from "./backup";
import { setCredentials, getCredentials } from "./secrets";
import { ensureAuthorized, setAppPassword, clearAppPassword, hasAppPassword, lockNow, configureAppLock, maybeShowFirstRunPrompt } from "./auth";
import { configPath, configExists, loadConfig, saveConfig, DEFAULT_CONFIG, DeployConfig, DeployTarget, remoteTreePath, ensureGitignored, scanRequestPath, scanResultPath } from "./config";
import { FtpilotPanel } from "./panel";
import { setupAgentSkill, isAgentSkillUpToDate, agentSkillFilesExist, SKILL_RELATIVE_PATH, AGENTS_DOC_RELATIVE_PATH } from "./agentSkill";
import { detectProject, findProjectCandidates } from "./detect";
import { exportSetup, importSetup } from "./share";
import * as ftpClient from "./ftpClient";

let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let panel: FtpilotPanel;
let setupRunning = false; // guards ftpilot.setup against overlapping invocations racing on saveConfig

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** Folder *names* only, never file contents or anything outside the FTP account(s) already saved for this project. Shared by "Scan Server Folder Structure" and "FTPilot: Setup". */
async function scanServerStructure(
  context: vscode.ExtensionContext,
  root: string,
  config: DeployConfig
): Promise<{ scanned: Record<string, { dirs: string[] }>; problems: string[] }> {
  const accounts = ["default", ...new Set(config.targets.map((t) => t.ftpUser).filter((u): u is string => !!u))];
  const scanned: Record<string, { dirs: string[] }> = {};
  const problems: string[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "FTPilot: scanning server folder structure…" },
    async () => {
      for (const account of accounts) {
        const creds = await getCredentials(context, root, account);
        if (!creds) {
          problems.push(`${account}: no saved credentials, skipped`);
          continue;
        }
        let client: Awaited<ReturnType<typeof ftpClient.connect>> | undefined;
        try {
          client = await ftpClient.connect(config, creds);
          scanned[account] = { dirs: await ftpClient.listRemoteDirTree(client, "/") };
        } catch (err) {
          problems.push(`${account}: ${(err as Error).message}`);
        } finally {
          client?.close();
        }
      }
    }
  );
  if (Object.keys(scanned).length) {
    const outPath = remoteTreePath(root);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify({ scannedAt: new Date().toISOString(), host: config.host, accounts: scanned }, null, 2) + "\n",
      "utf8"
    );
    // Reflects the live server layout at scan time and can go stale — not meant to be committed or shared.
    ensureGitignored(root, ".ftbdeploy/remote-tree.json");
  }
  return { scanned, problems };
}

/**
 * Handles a `.ftbdeploy/scan-request.json` dropped by a coding agent that has no VS Code command
 * access. The extension is already running (onStartupFinished) whenever the workspace is open, so
 * this is the one part of blocker #1 ("everything is Command-Palette-only") that's fixable without
 * a full CLI: the agent asks via a file, the extension — which already holds the FTP credentials in
 * SecretStorage — does the actual scan, and reports back via `scan-result.json`. Credentials still
 * never leave the extension host.
 */
async function handleScanRequest(context: vscode.ExtensionContext, root: string): Promise<void> {
  const reqPath = scanRequestPath(root);
  const resultPath = scanResultPath(root);
  const writeResult = (result: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, JSON.stringify(result, null, 2) + "\n", "utf8");
  };
  // Consumed immediately so a second request while this one is mid-flight doesn't double-trigger,
  // and so writeResult() below (a different file) can't be mistaken for a re-triggering edit.
  try {
    fs.rmSync(reqPath, { force: true });
  } catch {
    // Ignore — proceed with the scan regardless of whether cleanup succeeded.
  }

  let config;
  try {
    config = loadConfig(root, false);
  } catch (err) {
    writeResult({ status: "error", error: (err as Error).message });
    return;
  }
  if (!config.host) {
    writeResult({ status: "error", error: "FTP host isn't set yet — open the FTPilot panel and set it first, then request the scan again." });
    return;
  }
  // `force` the prompt: this scan is triggered by a file an agent (or any other local process)
  // dropped, not by a human action, so it must not ride a still-open auth-timeout window to use
  // the saved FTP credentials silently.
  if (!(await ensureAuthorized(context, "Scan the server's folder structure (requested by a coding agent)", true))) {
    writeResult({ status: "error", error: "Authorization was declined or timed out." });
    return;
  }

  const { scanned, problems } = await scanServerStructure(context, root, config);
  if (!Object.keys(scanned).length) {
    writeResult({ status: "error", error: `couldn't scan any account. ${problems.join(" ")}` });
    return;
  }
  writeResult({ status: "done", scannedAt: new Date().toISOString(), accounts: Object.keys(scanned), problems });
}

function titleCaseFolderName(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim().split(" ").filter(Boolean);
  return words.length ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") : name;
}

/** Matches detect.ts's own cwd normalization so a hand-edited "./apps/web" or "apps/web/" still lines up with a freshly detected "apps/web". */
function normalizeCwd(cwd?: string): string {
  return (cwd ?? "").replace(/^\.\/?/, "").replace(/\/+$/, "");
}

/** "apps/api" -> "Api (apps)" so same-named folders in different containers (apps/api, packages/api) don't produce two identically-named targets. */
function labelForCandidate(root: string, cwd: string | undefined): string {
  if (!cwd) return titleCaseFolderName(path.basename(root));
  const parts = cwd.split("/");
  const name = titleCaseFolderName(parts[parts.length - 1]);
  return parts.length > 1 ? `${name} (${parts[0]})` : name;
}

/**
 * Runs local project detection across the workspace (root + common monorepo/frontend folders)
 * and creates a target for every candidate that doesn't already have one. Never touches an
 * existing target's fields — a folder that already has a target (found or previously created) is
 * left exactly as-is and reported as "skipped", so this command is safe to re-run without
 * clobbering a manually-corrected buildCommand/localDir. Refreshing one target's detection is the
 * per-target "Detect" button's job in the panel, done deliberately and reviewed before save.
 */
function proposeTargetsFromLocalDetection(root: string, config: DeployConfig): { created: string[]; skipped: string[] } {
  const created: string[] = [];
  const skipped: string[] = [];
  for (const candidateRel of findProjectCandidates(root)) {
    const det = detectProject(root, candidateRel);
    if (!det.buildCommand && !det.localDir) continue;
    const cwd = det.cwd || undefined;
    const existing = config.targets.find((t) => normalizeCwd(t.cwd) === normalizeCwd(cwd));
    if (existing) {
      skipped.push(existing.name);
      continue;
    }
    const target: DeployTarget = {
      id: crypto.randomUUID(),
      name: labelForCandidate(root, cwd),
      cwd,
      buildCommand: det.buildCommand,
      localDir: det.localDir ?? "",
      remoteDir: "",
    };
    config.targets.push(target);
    created.push(target.name);
  }
  return { created, skipped };
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("FTPilot");
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.text = "$(cloud-upload) Deploy";
  statusBar.tooltip = "FTPilot: build and upload the deploy branch to your cPanel server(s)";
  statusBar.command = "ftpilot.deploy";
  statusBar.show();
  context.subscriptions.push(output, statusBar);

  panel = new FtpilotPanel(context);
  const dashboard = new Dashboard(context);
  context.subscriptions.push(dashboard);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(Dashboard.viewType, dashboard, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  const onProgress = (state: DeployState, metrics?: Metrics) => {
    panel.reportProgress(state);
    dashboard.update(state, metrics);
  };
  context.subscriptions.push(panel); // closes any open "Check connection" FTP session on deactivate
  context.subscriptions.push(
    // Keep the form alive while the sidebar is hidden, so unsaved typing (incl. passwords) isn't lost.
    vscode.window.registerWebviewViewProvider(FtpilotPanel.viewType, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("ftpilot.openInEditor", () => panel.openInEditor()),
    vscode.commands.registerCommand("ftpilot.showOutput", () => output.show(true)),
    vscode.commands.registerCommand("ftpilot.openDashboard", () => dashboard.open()),
    vscode.commands.registerCommand("ftpilot.toggleGeekMode", async () => {
      const cfg = vscode.workspace.getConfiguration("ftpilot");
      const on = !cfg.get<boolean>("geekMode", false);
      await cfg.update("geekMode", on, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(on ? "FTPilot: Geek Mode on. The dashboard opens when a deploy starts." : "FTPilot: Geek Mode off.");
    }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("ftpilot.geekMode")) panel.refresh(); }),
    vscode.commands.registerCommand("ftpilot.setAppPassword", async () => {
      await setAppPassword(context);
    }),
    vscode.commands.registerCommand("ftpilot.configureAppLock", async () => {
      await configureAppLock(context);
    }),
    vscode.commands.registerCommand("ftpilot.removeAppPassword", async () => {
      if (!(await hasAppPassword(context))) {
        void vscode.window.showInformationMessage("FTPilot: no app password is set.");
        return;
      }
      if (!(await ensureAuthorized(context, "Remove the FTPilot app password"))) return;
      await clearAppPassword(context);
      void vscode.window.showInformationMessage("FTPilot: app password removed. Touch ID / Windows Hello (if available) will be used instead.");
    }),
    vscode.commands.registerCommand("ftpilot.lockNow", () => {
      lockNow();
      void vscode.window.showInformationMessage("FTPilot: locked. The next deploy or credential change will ask for authentication.");
    }),
    vscode.commands.registerCommand("ftpilot.cancelDeploy", () => cancelDeploy()),
    // From the panel (already confirmed there) or the Command Palette (pick + confirm here).
    vscode.commands.registerCommand("ftpilot.rollback", async (args?: { snapshotId?: string; confirmed?: boolean }) => {
      const root = getWorkspaceRoot();
      if (!root) return;
      let id = args?.snapshotId;
      if (!id) {
        // Only the most recent deploy can be undone (then the one before it, and so on).
        const nextId = rollbackableId(root);
        const usable = listSnapshots(root).filter((i) => i.id === nextId);
        if (!usable.length) {
          void vscode.window.showInformationMessage("FTPilot: nothing to roll back. Only the most recent deploy can be rolled back, and only if a rollback copy was saved before it.");
          return;
        }
        const pick = await vscode.window.showQuickPick(
          usable.map((i) => ({
            label: new Date(i.createdAt).toLocaleString(),
            description: `${i.branch ?? ""}${i.commit ? ` @ ${i.commit}` : ""}`,
            detail: i.targets.map((t) => `${t.name}: ${t.restore.length} to restore, ${t.created.length} to delete`).join(" · "),
            id: i.id,
          })),
          { placeHolder: "Roll back the most recent deploy" }
        );
        if (!pick) return;
        id = pick.id;
      }
      if (!args?.confirmed) {
        const ok = await vscode.window.showWarningMessage(
          "Roll back this deploy? The server files it overwrote or deleted are put back, files it created are deleted, and Node apps are restarted.",
          { modal: true },
          "Roll Back"
        );
        if (ok !== "Roll Back") return;
      }
      await runRollback(context, output, statusBar, { snapshotId: id, onProgress });
      panel.refresh();
    }),
    vscode.commands.registerCommand("ftpilot.preview", async (args?: { targetId?: string; compareRemote?: boolean; skipBuild?: boolean }) => {
      await runDeploy(context, output, statusBar, { dryRun: true, onlyTargetId: args?.targetId, compareRemote: args?.compareRemote, skipBuild: args?.skipBuild, onProgress });
      panel.refresh();
    }),
    // Uploads exactly what the preview showed: same scope, existing build output (no rebuild).
    vscode.commands.registerCommand("ftpilot.deployPreview", async (args?: { targetId?: string }) => {
      await runDeploy(context, output, statusBar, { skipBuild: true, onlyTargetId: args?.targetId, onProgress });
      panel.refresh();
    }),
    vscode.commands.registerCommand("ftpilot.openHelp", () =>
      vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.joinPath(context.extensionUri, "media", "HELP.md"))
    )
  );

  const watcher = vscode.workspace.createFileSystemWatcher("**/.ftbdeploy/config.json");
  watcher.onDidChange(() => panel.refresh());
  watcher.onDidCreate(() => panel.refresh());
  watcher.onDidDelete(() => panel.refresh());
  context.subscriptions.push(watcher);
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => panel.refresh()));

  // See handleScanRequest() — lets a coding agent ask for a server-structure scan by creating a
  // file, since it has no other way to invoke "FTPilot: Scan Server Folder Structure".
  const scanRequestWatcher = vscode.workspace.createFileSystemWatcher("**/.ftbdeploy/scan-request.json");
  scanRequestWatcher.onDidCreate((uri) => {
    const root = path.dirname(path.dirname(uri.fsPath)); // <root>/.ftbdeploy/scan-request.json
    ensureGitignored(root, ".ftbdeploy/scan-request.json");
    ensureGitignored(root, ".ftbdeploy/scan-result.json");
    void handleScanRequest(context, root);
  });
  context.subscriptions.push(scanRequestWatcher);
  // Covers a request file dropped while VS Code was closed — the watcher above only fires for
  // creations that happen after it's registered.
  {
    const root = getWorkspaceRoot();
    if (root && fs.existsSync(scanRequestPath(root))) {
      ensureGitignored(root, ".ftbdeploy/scan-request.json");
      ensureGitignored(root, ".ftbdeploy/scan-result.json");
      void handleScanRequest(context, root);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("ftpilot.deploy", async () => {
      const root = getWorkspaceRoot();
      if (root && !configExists(root)) {
        void vscode.window.showInformationMessage(
          "FTPilot isn't configured yet — open the FTPilot panel in the Activity Bar to set it up."
        );
        await vscode.commands.executeCommand("ftpilotPanel.focus");
        return;
      }
      await runDeploy(context, output, statusBar, { onProgress });
      panel.refresh();
    }),

    // Internal (not in the Command Palette): the per-target cloud icon in the panel.
    vscode.commands.registerCommand("ftpilot.deployTarget", async (targetId: string) => {
      await runDeploy(context, output, statusBar, { onlyTargetId: targetId, onProgress });
      panel.refresh();
    }),

    vscode.commands.registerCommand("ftpilot.fullRedeploy", async () => {
      await runDeploy(context, output, statusBar, { forceFull: true, onProgress });
      panel.refresh();
    }),

    vscode.commands.registerCommand("ftpilot.backup", async () => {
      await runBackup(context, output);
      panel.refresh();
    }),

    vscode.commands.registerCommand("ftpilot.setCredentials", async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      // "default" is only the internal storage key for this project's main login (keyed per
      // workspace folder in secrets.ts) — it is never shared across projects.
      const PROJECT_LOGIN = "This project's FTP login";
      let overrides: string[] = [];
      try {
        overrides = [...new Set(loadConfig(root, false).targets.map((t) => t.ftpUser).filter((u): u is string => !!u))];
      } catch {
        // no config / no targets yet — only the project login can be set
      }
      const picked = overrides.length
        ? await vscode.window.showQuickPick([PROJECT_LOGIN, ...overrides], {
            placeHolder: "Which login? (targets with their own FTP login are listed by username)",
          })
        : PROJECT_LOGIN;
      if (!picked) return;
      if (!(await ensureAuthorized(context, "Change the saved FTP login"))) return;
      const account = picked === PROJECT_LOGIN ? "default" : picked;
      const user = await vscode.window.showInputBox({ prompt: "FTP username" });
      if (!user) return;
      const password = await vscode.window.showInputBox({ prompt: "FTP password", password: true });
      if (!password) return;
      await setCredentials(context, root, account, { user, password });
      void vscode.window.showInformationMessage(`FTPilot: credentials saved for ${picked === PROJECT_LOGIN ? "this project" : `'${account}'`}.`);
    }),

    vscode.commands.registerCommand("ftpilot.editConfig", async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      if (!configExists(root)) {
        void vscode.window.showWarningMessage(
          "No config yet — open the FTPilot panel in the Activity Bar to set it up."
        );
        return;
      }
      const doc = await vscode.workspace.openTextDocument(configPath(root));
      await vscode.window.showTextDocument(doc);
    }),

    vscode.commands.registerCommand("ftpilot.exportSetup", async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      await exportSetup(context, root);
    }),

    vscode.commands.registerCommand("ftpilot.importSetup", async (fileUri?: vscode.Uri) => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      if (await importSetup(context, root, fileUri)) panel.refresh();
    }),

    vscode.commands.registerCommand("ftpilot.setupAgentSkill", async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      if (isAgentSkillUpToDate(root)) {
        void vscode.window.showInformationMessage("FTPilot: the AI agent deploy skill is already set up and up to date.");
        return;
      }
      let overwrite = true;
      if (agentSkillFilesExist(root)) {
        const choice = await vscode.window.showWarningMessage(
          `FTPilot: ${SKILL_RELATIVE_PATH} and/or ${AGENTS_DOC_RELATIVE_PATH} already exist with different content. Overwrite with the latest FTPilot instructions?`,
          { modal: true },
          "Overwrite"
        );
        if (choice !== "Overwrite") return;
        overwrite = true;
      }
      const { results, pointers } = setupAgentSkill(root, overwrite);
      const written = results.filter((r) => r.action === "created" || r.action === "updated").map((r) => r.relativePath);
      const linked = pointers.filter((p) => p.action === "updated").map((p) => p.relativePath);
      const summary = [
        written.length ? `Wrote ${written.join(" and ")}.` : "Already up to date.",
        linked.length ? `Linked from ${linked.join(" and ")}.` : "",
        "Commit these so every contributor's coding agent gets it. Say \"ready to deploy\" to a Claude Code session in this project to try it.",
      ].filter(Boolean).join(" ");
      void vscode.window.showInformationMessage(`FTPilot: ${summary}`, "Open SKILL.md").then((c) => {
        if (c) void vscode.workspace.openTextDocument(vscode.Uri.joinPath(vscode.Uri.file(root), SKILL_RELATIVE_PATH)).then((d) => vscode.window.showTextDocument(d));
      });
      panel.refresh();
    }),

    // Folder *names* only, never file contents or anything outside the FTP account(s) already
    // saved for this project — lets a coding agent match server folders to targets without ever
    // seeing the credentials that produced the listing.
    vscode.commands.registerCommand("ftpilot.scanRemoteStructure", async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      let config;
      try {
        config = loadConfig(root, false);
      } catch (err) {
        void vscode.window.showErrorMessage(`FTPilot: ${(err as Error).message}`);
        return;
      }
      if (!config.host) {
        void vscode.window.showWarningMessage("FTPilot: set the FTP host in the panel first, then scan.");
        return;
      }
      if (!(await ensureAuthorized(context, "Scan the server's folder structure"))) return;

      const { scanned, problems } = await scanServerStructure(context, root, config);
      if (!Object.keys(scanned).length) {
        void vscode.window.showErrorMessage(`FTPilot: couldn't scan any account. ${problems.join(" ")}`);
        return;
      }

      const dirCount = Object.values(scanned).reduce((n, a) => n + a.dirs.length, 0);
      const summary =
        `Scanned ${Object.keys(scanned).length} account(s), ${dirCount} folder(s) into .ftbdeploy/remote-tree.json.` +
        (problems.length ? ` (${problems.join("; ")})` : "") +
        ` Tell your coding agent to match it against your targets' remoteDir.`;
      void vscode.window.showInformationMessage(`FTPilot: ${summary}`, "Open remote-tree.json").then((c) => {
        if (c) void vscode.workspace.openTextDocument(remoteTreePath(root)).then((d) => vscode.window.showTextDocument(d));
      });
    }),

    // One command that does the whole first-run setup: detect the local project(s) and propose
    // targets, capture FTP host/login if not already saved, scan the server so an AI agent can
    // see its real folder structure, and write the AI agent skill — so a user only has to fill
    // in remoteDir (and review names) instead of hand-building the config from scratch.
    vscode.commands.registerCommand("ftpilot.setup", async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage("FTPilot: open a folder/workspace first.");
        return;
      }
      if (setupRunning) {
        void vscode.window.showWarningMessage("FTPilot: Setup is already running.");
        return;
      }
      setupRunning = true;
      try {
        let config: DeployConfig;
        if (configExists(root)) {
          try {
            config = loadConfig(root, false);
          } catch (err) {
            void vscode.window.showErrorMessage(`FTPilot: ${(err as Error).message}`);
            return;
          }
        } else {
          config = { ...DEFAULT_CONFIG, exclude: [...(DEFAULT_CONFIG.exclude ?? [])], targets: [] };
        }

        const { created, skipped } = proposeTargetsFromLocalDetection(root, config);
        if (!created.length && !config.targets.length) {
          void vscode.window.showWarningMessage(
            "FTPilot: couldn't detect a buildable project (looked for package.json in this folder, apps/*, packages/*, client, frontend, web, app). Open the FTPilot panel to add a target manually."
          );
          return;
        }

        saveConfig(root, config);
        ensureGitignored(root, ".ftbdeploy/manifest.json");

        let skillNote: string;
        if (isAgentSkillUpToDate(root)) {
          skillNote = "AI agent skill already up to date.";
        } else {
          const overwrite = !agentSkillFilesExist(root);
          const { results } = setupAgentSkill(root, overwrite);
          const wrote = results.some((r) => r.action === "created" || r.action === "updated");
          skillNote = wrote
            ? "Wrote the AI agent deploy skill."
            : `Left ${SKILL_RELATIVE_PATH} as-is (differs from FTPilot's version) — run "FTPilot: Set Up AI Agent Deploy Skill" to update it.`;
        }

        let scanNote: string;
        if (!config.host) {
          const host = await vscode.window.showInputBox({ prompt: "FTP host (e.g. ftp.example.com) — leave blank to skip the server scan for now", ignoreFocusOut: true });
          if (host?.trim()) {
            config.host = host.trim();
            const portStr = await vscode.window.showInputBox({
              prompt: "FTP port",
              value: String(config.port || 21),
              ignoreFocusOut: true,
              validateInput: (v) => (/^\d+$/.test(v.trim()) ? undefined : "Enter a port number"),
            });
            if (portStr?.trim()) config.port = parseInt(portStr.trim(), 10);
            const securePick = await vscode.window.showQuickPick(
              [
                { label: "FTPS (explicit TLS) — recommended", secure: true },
                { label: "Plain FTP — no encryption", secure: false },
              ],
              { placeHolder: "Connection security", ignoreFocusOut: true }
            );
            if (securePick) config.secure = securePick.secure;
            saveConfig(root, config);
          }
        }

        if (!config.host) {
          scanNote = "No FTP host set — skipped the server scan.";
        } else if (!(await ensureAuthorized(context, "Save/verify this project's FTP login and scan the server"))) {
          scanNote = "Authentication required — skipped the server scan.";
        } else {
          let creds = await getCredentials(context, root, "default");
          if (!creds) {
            const user = await vscode.window.showInputBox({ prompt: "FTP username", ignoreFocusOut: true });
            const password = user ? await vscode.window.showInputBox({ prompt: "FTP password", password: true, ignoreFocusOut: true }) : undefined;
            if (user && password) {
              await setCredentials(context, root, "default", { user, password });
              creds = { user, password };
            }
          }
          if (!creds) {
            scanNote = "No FTP login saved — skipped the server scan.";
          } else {
            const { scanned, problems } = await scanServerStructure(context, root, config);
            const dirCount = Object.values(scanned).reduce((n, a) => n + a.dirs.length, 0);
            scanNote = Object.keys(scanned).length
              ? `Scanned the server: ${dirCount} folder(s) found.`
              : `Couldn't scan the server (${problems.join("; ") || "connection failed"}).`;
          }
        }

        panel.refresh();

        const targetSummary = [
          created.length ? `created ${created.join(", ")}` : "",
          skipped.length ? `${skipped.length} folder(s) already had a target, left unchanged` : "",
        ].filter(Boolean).join("; ");
        const remoteDirNote = config.targets.some((t) => !t.remoteDir?.trim())
          ? " remoteDir still needs setting — say \"ready to deploy\" to your AI coding assistant, or set it in the panel."
          : "";

        void vscode.window
          .showInformationMessage(
            `FTPilot: ${targetSummary ? targetSummary + ". " : ""}${skillNote} ${scanNote}${remoteDirNote}`,
            "Open Panel"
          )
          .then((c) => {
            if (c) void vscode.commands.executeCommand("ftpilotPanel.focus");
          });
      } finally {
        setupRunning = false;
      }
    })
  );

  void maybeShowFirstRunPrompt(context);
}

export function deactivate(): void {
  // no-op
}
