import * as ftp from "basic-ftp";
import * as fs from "fs";
import * as path from "path";
import { Readable } from "stream";
import { DeployConfig } from "./config";
import { Credentials } from "./secrets";
import { walkDir } from "./manifest";

export async function connect(
  config: DeployConfig,
  creds: Credentials
): Promise<ftp.Client> {
  const client = new ftp.Client(30_000);
  await client.access({
    host: config.host,
    port: config.port,
    user: creds.user,
    password: creds.password,
    secure: config.secure,
    secureOptions: config.secure && config.allowInvalidCert ? { rejectUnauthorized: false } : undefined,
  });
  return client;
}

export interface TlsDiagnosis {
  /** Plain-language explanation. */
  message: string;
  /** The certificate is the problem (not login/network). */
  certIssue: boolean;
  /** Server doesn't offer FTPS at all. */
  unsupported?: boolean;
  /** Server refuses plain FTP. */
  requiresTls?: boolean;
  /** A hostname the certificate *is* valid for, when that can be read from it. */
  suggestedHost?: string;
}

const CERT_CODES = new Set([
  "ERR_TLS_CERT_ALTNAME_INVALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

/**
 * Explains an FTPS failure. Shared cPanel hosts commonly present a certificate for the
 * server's own hostname rather than ftp.<your-domain>; in that case the cert's names are
 * read so the UI can offer "use this hostname instead" rather than disabling verification.
 */
export function diagnoseTlsError(err: unknown): TlsDiagnosis | undefined {
  const e = err as { code?: string | number; message?: string; cert?: { subjectaltname?: string; subject?: { CN?: string } } };
  const msg = e?.message ?? "";
  if (typeof e?.code === "number") {
    // Server insists on encryption (reply to a plain login). "530 Login authentication failed"
    // is just a wrong password and must NOT land here.
    if ((e.code === 530 || e.code === 534) && /\b(TLS|SSL|encrypt\w*|secure)\b/i.test(msg)) {
      return { message: `This server requires encryption (${msg.trim()}). Set Protocol to FTPS.`, certIssue: false, requiresTls: true };
    }
    // Reply to AUTH TLS itself: the command isn't supported.
    if ([500, 502, 504].includes(e.code) && /AUTH|TLS|SSL|security|not (understood|implemented|supported)/i.test(msg)) {
      return { message: `This server doesn't offer FTPS (${msg.trim()}).`, certIssue: false, unsupported: true };
    }
    return undefined;
  }
  const code = typeof e?.code === "string" ? e.code : "";
  if (!CERT_CODES.has(code) && !/certificate|altnames|self[- ]signed/i.test(msg)) return undefined;

  const names = (e.cert?.subjectaltname ?? "")
    .split(",")
    .map((n) => n.trim().replace(/^DNS:/, ""))
    .filter((n) => n && !n.startsWith("IP Address"));
  if (!names.length && e.cert?.subject?.CN) names.push(e.cert.subject.CN);
  // A wildcard can't be dialled directly; prefer a concrete name.
  const suggestedHost = names.find((n) => !n.startsWith("*."));

  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return {
      message: `The server's certificate isn't valid for this hostname${names.length ? `; it's issued for ${names.slice(0, 3).join(", ")}` : ""}.`,
      certIssue: true,
      suggestedHost,
    };
  }
  if (code === "CERT_HAS_EXPIRED") return { message: "The server's certificate has expired.", certIssue: true };
  if (/SELF_SIGNED/.test(code) || /self[- ]signed/i.test(msg)) {
    return { message: "The server uses a self-signed certificate, which can't be verified.", certIssue: true };
  }
  return { message: `The server's certificate couldn't be verified (${code || msg}).`, certIssue: true };
}

export function remoteJoin(remoteDir: string, relPath: string): string {
  // Always use posix-style separators for FTP paths, regardless of host OS.
  const normalizedRel = relPath.split(path.sep).join("/");
  return `${remoteDir.replace(/\/+$/, "")}/${normalizedRel}`;
}

/**
 * Recursively lists everything under remoteDir that isn't a directory (files and symlinks) as
 * relative path -> size. Only a missing *top* folder (550) counts as empty; any other listing
 * failure throws, because callers (the rollback snapshot) treat "not listed" as "doesn't exist",
 * and a silently skipped subfolder would make a rollback delete real files.
 */
export async function listRemoteFiles(client: ftp.Client, remoteDir: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const base = remoteDir.replace(/\/+$/, "");
  async function walk(rel: string): Promise<void> {
    let entries: ftp.FileInfo[];
    try {
      entries = await client.list(rel ? `${base}/${rel}` : base || "/");
    } catch (err) {
      if (!rel && (err as { code?: unknown }).code === 550) return; // target folder not created yet
      throw new Error(`couldn't list ${rel ? `${base}/${rel}` : base || "/"} on the server: ${(err as Error).message.trim()}`);
    }
    for (const e of entries) {
      if (e.name === "." || e.name === "..") continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) await walk(child);
      else out.set(child, e.size); // files, symlinks, anything else: it exists
    }
  }
  await walk("");
  return out;
}

/**
 * Lists directory *names* only (no files) under `root`, down to `maxDepth` levels, for a
 * human or an AI agent to eyeball and match against deploy targets — never file contents,
 * never anything from outside the account this connection is scoped to. Capped at `maxEntries`
 * total directories so a huge/junk-filled account can't hang the scan or blow up the output file.
 * Hidden dirs (leading `.`) are skipped: cPanel/system housekeeping, never a deploy target.
 */
export async function listRemoteDirTree(client: ftp.Client, root: string, maxDepth = 3, maxEntries = 500): Promise<string[]> {
  const base = root.replace(/\/+$/, "") || "/";
  const dirs: string[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    if (dirs.length >= maxEntries) return;
    let entries: ftp.FileInfo[];
    try {
      entries = await client.list(rel ? `${base}/${rel}` : base);
    } catch (err) {
      if (!rel && (err as { code?: unknown }).code === 550) return; // root not created yet
      throw new Error(`couldn't list ${rel ? `${base}/${rel}` : base} on the server: ${(err as Error).message.trim()}`);
    }
    for (const e of entries) {
      if (!e.isDirectory || e.name === "." || e.name === ".." || e.name.startsWith(".")) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      dirs.push(child);
      if (dirs.length >= maxEntries) return;
      if (depth < maxDepth) await walk(child, depth + 1);
    }
  }
  await walk("", 1);
  return dirs;
}

/**
 * Every folder needed for `dirs`, parents included, grouped by depth. Folders within one group
 * can be created in any order (or at once) after the group before it exists.
 */
export function folderLevels(dirs: string[]): string[][] {
  const levels: string[][] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const abs = dir.startsWith("/");
    const parts = dir.split("/").filter((p) => p && p !== ".");
    for (let i = 1; i <= parts.length; i++) {
      const p = (abs ? "/" : "") + parts.slice(0, i).join("/");
      if (seen.has(p)) continue;
      seen.add(p);
      (levels[i - 1] ??= []).push(p);
    }
  }
  return levels;
}

/** One command per folder. "Already exists" is normal; a real failure shows up when a file is sent there. */
export async function makeDir(client: ftp.Client, dir: string): Promise<void> {
  await client.sendIgnoringError(`MKD ${dir}`);
}

export async function removeOne(
  client: ftp.Client,
  remoteDir: string,
  relPath: string
): Promise<void> {
  const remotePath = remoteJoin(remoteDir, relPath);
  try {
    await client.remove(remotePath);
  } catch (err) {
    // Only "not there" is fine. A dropped connection must reach the pool (to retry on a fresh
    // one) and a permission error must fail loudly, not be counted as removed.
    if ((err as { code?: unknown }).code === 550 && !/permission|denied|not allowed|privilege/i.test((err as Error).message)) return;
    throw err;
  }
}

export async function touchRestartFile(
  client: ftp.Client,
  restartFilePath: string
): Promise<void> {
  const dir = path.posix.dirname(restartFilePath);
  await ensureRemoteDir(client, dir);
  const content = Readable.from(Buffer.from(new Date().toISOString()));
  await client.uploadFrom(content, restartFilePath);
}

/** Recursively downloads every file under remoteDir into localDestDir, preserving structure. Read-only on the server. */
export async function downloadDir(
  client: ftp.Client,
  remoteDir: string,
  localDestDir: string
): Promise<void> {
  fs.mkdirSync(localDestDir, { recursive: true });
  await client.downloadToDir(localDestDir, remoteDir);
}

async function ensureRemoteDir(client: ftp.Client, remoteDir: string): Promise<void> {
  const cwd = await client.pwd();
  await client.ensureDir(remoteDir);
  await client.cd(cwd);
}
