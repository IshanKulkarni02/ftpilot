# Sharing a FTPilot setup

A **setup file** (`*.ftpilot`) carries everything needed to deploy a project, so a colleague goes
from a fresh clone to a working deploy without retyping anything.

## Why it exists

| Lives in | Committed? | Moved by a setup file |
| --- | --- | --- |
| `.ftbdeploy/config.json` — host, port, protocol, branch, targets, excludes, plain env vars | yes | yes |
| VS Code SecretStorage — FTP username + password per account | never | optionally |
| VS Code SecretStorage — values of env vars flagged `secret` | never | optionally |
| `.ftbdeploy/manifest.json`, `rollback/`, `remote-tree.json` — per-machine deploy state | no | no (rebuilt on first deploy) |

Without a setup file, a teammate who clones the repo gets the config but no login, and has to be
told the host, which account to use, and the password by hand.

## Exporting

**FTPilot: Export Setup to a Shareable File…**, or *Export setup* in the panel header.

Two modes:

- **Everything, including FTP passwords (encrypted).** Includes the project FTP login, every
  per-target `ftpUser` override login saved on this machine, and all secret env values. Requires
  App Lock authentication (if on) and a passphrase of at least 10 characters.
- **Config only — no passwords (plain).** Plain JSON, no secrets. Safe to commit, email or paste.
  The recipient adds their own login after importing.

If a login or a secret env value isn't saved on this machine, the export says which and asks
before continuing — the file simply won't contain it.

Saving an encrypted file inside the repo appends its path to `.gitignore` automatically.

## Importing

**FTPilot: Import Setup from a File…**, or right-click the `.ftpilot` file in the Explorer, or
*Import Setup File* on the empty FTPilot panel.

1. Prompts for the passphrase (re-prompts on a typo; Esc cancels).
2. Shows a summary — server, branch, target names, which logins are included — and asks to confirm.
   If the project already has a config, the confirmation says it is being **replaced**.
3. Writes `.ftbdeploy/config.json` and stores any logins and secret env values in *this* machine's
   SecretStorage (OS keychain). Nothing secret is written into the repo.
4. If the config has gaps, the problems are listed so they can be fixed in the panel.
   If it carried no login, it offers to set one right away.

## File format

```jsonc
// encrypted
{
  "ftpilotShare": 1,
  "encrypted": true,
  "cipher": "aes-256-gcm",
  "kdf": { "name": "scrypt", "salt": "<base64>", "N": 32768, "r": 8, "p": 1, "keyLen": 32 },
  "iv": "<base64>",
  "tag": "<base64>",
  "payload": "<base64 ciphertext>"
}

// config only
{ "ftpilotShare": 1, "encrypted": false, "payload": { "config": { … }, "logins": [], "envSecrets": [] } }
```

The plaintext payload is `{ createdAt, project, config, logins[], envSecrets[] }`
(`src/share.ts`). `logins[].account` is `"default"` for the project login, otherwise the override
username, matching how `src/secrets.ts` keys SecretStorage. `envSecrets[].targetId` is the
target's stable `id`, so a later rename doesn't orphan the value.

## Threat model

- **Encryption.** AES-256-GCM. The key comes from scrypt (N=2¹⁵, r=8, p=1, 32-byte key) over a
  random 16-byte salt; a random 12-byte IV per file. The format string is bound in as additional
  authenticated data, so a bundle can't be replayed as a different payload.
- **Tampering.** Any edit to the ciphertext, IV, tag, salt or KDF parameters fails the GCM tag
  check and is reported as a wrong passphrase / modified file. Nothing partial is imported.
- **Passphrase strength is the whole security boundary.** A short or guessable passphrase makes
  the file brute-forceable offline by whoever holds it. Use a long random one.
- **Send the passphrase out of band.** File over email/Slack, passphrase over a different channel.
  Both in one thread means one compromised inbox gives up the FTP account.
- **The file does not expire or revoke.** Anyone who keeps a copy and the passphrase keeps the
  credentials. Rotate the FTP password when someone leaves, and prefer a per-person cPanel FTP
  account (`ftpUser` on a target) over sharing one login.
- **Prefer config-only where it works.** If your colleague has their own FTP account, send the
  config-only file and let them enter their own login — no password ever leaves your machine.
