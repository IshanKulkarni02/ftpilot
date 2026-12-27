import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import {
  DeployConfig,
  configExists,
  loadConfig,
  saveConfig,
  validateTargets,
  ensureGitignored,
  manifestPath,
  remoteTreePath,
} from "./config";
import { listSnapshots, snapshotDir } from "./rollback";
import {
  getCredentials,
  setCredentials,
  getEnvSecret,
  setEnvSecret,
} from "./secrets";
import { ensureAuthorized } from "./auth";

/**
 * A portable setup bundle: everything a colleague needs to deploy this project from a fresh
 * clone. `config.json` alone is safe to commit, but FTP logins live in SecretStorage and never
 * reach the repo — so handing over a working setup otherwise means re-typing hosts, targets and
 * passwords by hand. A bundle moves all of it in one file, and whenever it carries passwords it
 * is encrypted with a passphrase shared out-of-band (never alongside the file).
 */

export const SHARE_VERSION = 1;
export const SHARE_EXT = "ftpilot";
export const DEFAULT_SHARE_FILENAME = `ftpilot-setup.${SHARE_EXT}`;

/** One saved FTP login. `account` is "default" for the project login, else the override username. */
export interface SharedLogin {
  account: string;
  user: string;
  password: string;
}

/** One secret-flagged env var value, keyed the same way SecretStorage keys it. */
export interface SharedEnvSecret {
  targetId: string;
  key: string;
  value: string;
}

export interface SharePayload {
  createdAt: string;
  /** Workspace folder name of the machine that exported it — context only, never used as a path. */
  project?: string;
  config: DeployConfig;
  logins: SharedLogin[];
  envSecrets: SharedEnvSecret[];
}

interface PlainEnvelope {
  ftpilotShare: number;
  encrypted: false;
  payload: SharePayload;
}

interface EncryptedEnvelope {
  ftpilotShare: number;
  encrypted: true;
  cipher: "aes-256-gcm";
  kdf: { name: "scrypt"; salt: string; N: number; r: number; p: number; keyLen: number };
  iv: string;
  tag: string;
  payload: string;
}

type Envelope = PlainEnvelope | EncryptedEnvelope;

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keyLen: 32 } as const;
/** Binds the ciphertext to this format, so a bundle can't be replayed as some other payload. */
const AAD = Buffer.from(`ftpilot-share-v${SHARE_VERSION}`, "utf8");
const MIN_PASSPHRASE = 10;

function deriveKey(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number; keyLen: number }): Buffer {
  // maxmem must cover 128 * N * r; node's 32 MB default is below what N=2^15 needs.
  return crypto.scryptSync(passphrase.normalize("NFKC"), salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: 256 * 1024 * 1024,
  });
}

export function encryptBundle(payload: SharePayload, passphrase: string): string {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt, SCRYPT);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
    cipher.final(),
  ]);
  const envelope: EncryptedEnvelope = {
    ftpilotShare: SHARE_VERSION,
    encrypted: true,
    cipher: "aes-256-gcm",
    kdf: { name: "scrypt", salt: salt.toString("base64"), ...SCRYPT },
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    payload: data.toString("base64"),
  };
  return JSON.stringify(envelope, null, 2);
}

/** Thrown when the passphrase is wrong or the file was altered — the caller re-prompts instead of failing. */
export class BadPassphraseError extends Error {}

export function parseEnvelope(fileText: string): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText);
  } catch {
    throw new Error("Not a FTPilot setup file (unreadable JSON).");
  }
  const env = parsed as Partial<EncryptedEnvelope>;
  if (!env || typeof env !== "object" || typeof env.ftpilotShare !== "number") {
    throw new Error("Not a FTPilot setup file — export one with “FTPilot: Export Setup”.");
  }
  if (env.ftpilotShare > SHARE_VERSION) {
    throw new Error(
      `This setup file was made by a newer FTPilot (format v${env.ftpilotShare}). Update the extension and try again.`
    );
  }
  return parsed as Envelope;
}

export function decryptBundle(envelope: EncryptedEnvelope, passphrase: string): SharePayload {
  const kdf = envelope.kdf;
  if (!kdf || kdf.name !== "scrypt" || envelope.cipher !== "aes-256-gcm") {
    throw new Error("Unsupported encryption in this setup file.");
  }
  const key = deriveKey(passphrase, Buffer.from(kdf.salt, "base64"), {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    keyLen: kdf.keyLen,
  });
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(AAD);
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  let json: string;
  try {
    json = Buffer.concat([
      decipher.update(Buffer.from(envelope.payload, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new BadPassphraseError("Wrong passphrase, or the file has been modified.");
  }
  return normalizePayload(JSON.parse(json));
}

function normalizePayload(raw: unknown): SharePayload {
  const p = (raw ?? {}) as Partial<SharePayload>;
  if (!p.config || typeof p.config !== "object" || !Array.isArray((p.config as DeployConfig).targets)) {
    throw new Error("This setup file has no deploy configuration in it.");
  }
  return {
    createdAt: typeof p.createdAt === "string" ? p.createdAt : "",
    project: typeof p.project === "string" ? p.project : undefined,
    config: p.config as DeployConfig,
    logins: Array.isArray(p.logins)
      ? p.logins.filter((l): l is SharedLogin => !!l && !!l.account && !!l.user && !!l.password)
      : [],
    envSecrets: Array.isArray(p.envSecrets)
      ? p.envSecrets.filter((e): e is SharedEnvSecret => !!e && !!e.targetId && !!e.key && typeof e.value === "string")
      : [],
  };
}

/** SecretStorage key for a target's env secrets: its stable id, falling back to name for pre-id targets. */
function envKeyFor(target: { id?: string; name: string }): string {
  return target.id || target.name;
}

/** Every account name whose login this config can use: the project login plus each per-target override. */
export function accountsIn(config: DeployConfig): string[] {
  const overrides = config.targets.map((t) => t.ftpUser?.trim()).filter((u): u is string => !!u);
  return ["default", ...new Set(overrides)];
}

async function collectSecrets(
  context: vscode.ExtensionContext,
  root: string,
  config: DeployConfig
): Promise<{ logins: SharedLogin[]; envSecrets: SharedEnvSecret[]; missing: string[] }> {
  const logins: SharedLogin[] = [];
  const missing: string[] = [];
  for (const account of accountsIn(config)) {
    const creds = await getCredentials(context, root, account);
    if (creds) logins.push({ account, user: creds.user, password: creds.password });
    else missing.push(account === "default" ? "this project's FTP login" : `login for '${account}'`);
  }
  const envSecrets: SharedEnvSecret[] = [];
  for (const target of config.targets) {
    for (const v of target.env ?? []) {
      if (!v.secret || !v.key) continue;
      const targetId = envKeyFor(target);
      const value = await getEnvSecret(context, root, targetId, v.key);
      if (value !== undefined) envSecrets.push({ targetId, key: v.key, value });
      else missing.push(`${target.name}: ${v.key}`);
    }
  }
  return { logins, envSecrets, missing };
}

async function askNewPassphrase(): Promise<string | undefined> {
  const first = await vscode.window.showInputBox({
    prompt: `Passphrase to encrypt this setup file (at least ${MIN_PASSPHRASE} characters)`,
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) =>
      v.trim().length < MIN_PASSPHRASE ? `At least ${MIN_PASSPHRASE} characters.` : undefined,
  });
  if (!first) return undefined;
  const again = await vscode.window.showInputBox({
    prompt: "Confirm the passphrase",
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v === first ? undefined : "Doesn't match the passphrase above."),
  });
  if (!again) return undefined;
  return first;
}

/**
 * Writes a setup bundle. Passwords are optional: a config-only bundle is plain JSON and safe to
 * commit or paste in chat, while anything carrying a password is always encrypted.
 */
export async function exportSetup(
  context: vscode.ExtensionContext,
  root: string
): Promise<void> {
  if (!configExists(root)) {
    void vscode.window.showWarningMessage(
      "FTPilot: nothing to export yet — set up this project in the FTPilot panel first."
    );
    return;
  }
  const config = loadConfig(root, false);

  const WITH = "Everything, including FTP passwords (encrypted)";
  const WITHOUT = "Config only — no passwords (plain, safe to commit)";
  const choice = await vscode.window.showQuickPick([WITH, WITHOUT], {
    placeHolder: "What should the setup file contain?",
    ignoreFocusOut: true,
  });
  if (!choice) return;
  const includeSecrets = choice === WITH;

  let payload: SharePayload = {
    createdAt: new Date().toISOString(),
    project: path.basename(root),
    config,
    logins: [],
    envSecrets: [],
  };
  let passphrase: string | undefined;

  if (includeSecrets) {
    if (!(await ensureAuthorized(context, "Export this project's saved FTP logins to a file"))) return;
    const { logins, envSecrets, missing } = await collectSecrets(context, root, config);
    if (!logins.length) {
      void vscode.window.showWarningMessage(
        "FTPilot: no FTP login is saved on this machine yet, so there's nothing to include. Run “FTPilot: Set FTP Credentials” first, or export config only."
      );
      return;
    }
    if (missing.length) {
      const go = await vscode.window.showWarningMessage(
        `FTPilot: not saved on this machine, so it can't be included: ${missing.join(", ")}. Export anyway?`,
        { modal: true },
        "Export anyway"
      );
      if (go !== "Export anyway") return;
    }
    payload = { ...payload, logins, envSecrets };
    passphrase = await askNewPassphrase();
    if (!passphrase) return;
  }

  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(root, DEFAULT_SHARE_FILENAME)),
    filters: { "FTPilot setup": [SHARE_EXT, "json"] },
    saveLabel: "Export Setup",
  });
  if (!target) return;

  const text = passphrase
    ? encryptBundle(payload, passphrase)
    : JSON.stringify({ ftpilotShare: SHARE_VERSION, encrypted: false, payload } satisfies PlainEnvelope, null, 2);
  fs.writeFileSync(target.fsPath, text, { encoding: "utf8", mode: 0o600 });

  // An encrypted bundle is still a password file: keep it out of the repo if it landed inside one.
  const inside = path.relative(root, target.fsPath);
  if (includeSecrets && inside && !inside.startsWith("..") && !path.isAbsolute(inside)) {
    ensureGitignored(root, inside.split(path.sep).join("/"));
  }

  const reveal = "Show File";
  const picked = await vscode.window.showInformationMessage(
    includeSecrets
      ? `FTPilot: exported ${payload.config.targets.length} target(s) and ${payload.logins.length} login(s), encrypted. Send the passphrase separately from the file — never in the same message.`
      : `FTPilot: exported ${payload.config.targets.length} target(s), no passwords included. Your colleague adds their own login after importing.`,
    reveal
  );
  if (picked === reveal) await vscode.commands.executeCommand("revealFileInOS", target);
}

function summarize(payload: SharePayload): string {
  const c = payload.config;
  const lines = [
    `Server: ${c.host || "(not set)"}${c.port && c.port !== 21 ? `:${c.port}` : ""}${c.secure ? " (FTPS)" : " (plain FTP)"}`,
    `Deploy branch: ${c.deployBranch || "(not set)"}`,
    `Targets: ${c.targets.length ? c.targets.map((t) => t.name).join(", ") : "none"}`,
    payload.logins.length
      ? `FTP logins included: ${payload.logins.map((l) => l.user).join(", ")}`
      : "FTP logins: not included — you'll add your own",
  ];
  if (payload.envSecrets.length) lines.push(`Secret env values included: ${payload.envSecrets.length}`);
  if (payload.project) lines.push(`Exported from: ${payload.project}`);
  return lines.join("\n");
}

/**
 * Reads a setup bundle into this workspace: writes `.ftbdeploy/config.json` and stores any
 * logins/env secrets it carries in this machine's SecretStorage. Returns true if anything changed.
 */
export async function importSetup(
  context: vscode.ExtensionContext,
  root: string,
  fileUri?: vscode.Uri
): Promise<boolean> {
  const picked =
    fileUri ??
    (
      await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: "Import Setup",
        filters: { "FTPilot setup": [SHARE_EXT, "json"] },
      })
    )?.[0];
  if (!picked) return false;

  let envelope: Envelope;
  try {
    envelope = parseEnvelope(fs.readFileSync(picked.fsPath, "utf8"));
  } catch (e) {
    void vscode.window.showErrorMessage(`FTPilot: ${(e as Error).message}`);
    return false;
  }

  let payload: SharePayload;
  if (envelope.encrypted) {
    const got = await promptDecrypt(envelope);
    if (!got) return false;
    payload = got;
  } else {
    try {
      payload = normalizePayload(envelope.payload);
    } catch (e) {
      void vscode.window.showErrorMessage(`FTPilot: ${(e as Error).message}`);
      return false;
    }
  }

  const replacing = configExists(root);
  const confirm = await vscode.window.showWarningMessage(
    replacing
      ? "Replace this project's FTPilot configuration with the imported setup?"
      : "Import this FTPilot setup into this project?",
    { modal: true, detail: summarize(payload) },
    replacing ? "Replace Configuration" : "Import"
  );
  if (!confirm) return false;

  if (payload.logins.length || payload.envSecrets.length) {
    if (!(await ensureAuthorized(context, "Import FTP logins into this machine's keychain"))) return false;
  }

  const previousHost = replacing ? loadConfig(root, false).host : "";
  saveConfig(root, payload.config);
  await discardStaleLocalState(root, previousHost, payload.config.host);
  for (const l of payload.logins) {
    await setCredentials(context, root, l.account, { user: l.user, password: l.password });
  }
  for (const s of payload.envSecrets) {
    await setEnvSecret(context, root, s.targetId, s.key, s.value);
  }

  const problems = validateTargets(payload.config.targets);
  if (problems.length) {
    void vscode.window.showWarningMessage(
      `FTPilot: imported, but the configuration needs fixing before it will deploy:\n  ${problems.join("\n  ")}`
    );
    return true;
  }

  if (!payload.logins.length) {
    const add = "Set FTP Login";
    const next = await vscode.window.showInformationMessage(
      "FTPilot: setup imported. It carries no password — add your own FTP login to start deploying.",
      add
    );
    if (next === add) await vscode.commands.executeCommand("ftpilot.setCredentials");
    return true;
  }

  void vscode.window.showInformationMessage(
    `FTPilot: setup imported — ${payload.config.targets.length} target(s) and ${payload.logins.length} login(s) ready. Check the connection in the FTPilot panel, then deploy.`
  );
  return true;
}

/** Re-prompts on a wrong passphrase (typos are the common case) until the user cancels. */
async function promptDecrypt(envelope: EncryptedEnvelope): Promise<SharePayload | undefined> {
  let prompt = "Passphrase for this setup file";
  for (;;) {
    const pass = await vscode.window.showInputBox({
      prompt,
      password: true,
      ignoreFocusOut: true,
    });
    if (!pass) return undefined;
    try {
      return decryptBundle(envelope, pass);
    } catch (e) {
      if (e instanceof BadPassphraseError) {
        prompt = "Wrong passphrase — try again (Esc to cancel)";
        continue;
      }
      void vscode.window.showErrorMessage(`FTPilot: ${(e as Error).message}`);
      return undefined;
    }
  }
}

/**
 * The manifest and the cached remote tree describe *this* machine's last deploy to the *old*
 * server. Kept across an import, incremental mode would skip uploads for files it thinks are
 * already there and consider old entries deletable, so both are dropped — the next deploy simply
 * re-scans and uploads everything, deleting nothing.
 *
 * Rollback snapshots hold the old server's actual file contents, and `runRollback` doesn't check
 * which host a snapshot came from, so restoring one after a host change would push another
 * server's files. Those are only offered for deletion, never removed silently: they may be the
 * only copy of something.
 */
async function discardStaleLocalState(root: string, previousHost: string, newHost: string): Promise<void> {
  for (const p of [manifestPath(root), remoteTreePath(root)]) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // A leftover manifest only costs one full re-upload; not worth failing the import over.
    }
  }
  const hostChanged = !!previousHost && previousHost !== newHost;
  if (!hostChanged) return;
  const stale = listSnapshots(root).filter((s) => !s.rolledBackAt);
  if (!stale.length) return;
  const del = "Delete Old Snapshots";
  const choice = await vscode.window.showWarningMessage(
    `FTPilot: ${stale.length} rollback snapshot(s) here hold files from ${previousHost}. Rolling one back now would upload them to ${newHost}.`,
    { modal: true, detail: "Delete them, or keep them if you still need those files." },
    del,
    "Keep"
  );
  if (choice !== del) return;
  for (const snap of stale) {
    try {
      fs.rmSync(snapshotDir(root, snap.id), { recursive: true, force: true });
    } catch (e) {
      void vscode.window.showWarningMessage(`FTPilot: couldn't delete snapshot ${snap.id}: ${(e as Error).message}`);
    }
  }
}
