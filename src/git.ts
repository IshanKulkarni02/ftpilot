import { execFile } from "child_process";

export function getCurrentBranch(cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr || err.message));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

export function checkoutBranch(cwd: string, branch: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // execFile has no shell, so there's no metacharacter risk — but a branch name starting with
    // "-" would be parsed by git as an option rather than a ref. Reject it instead of letting a
    // config-supplied deployBranch smuggle git flags in.
    if (branch.startsWith("-")) {
      reject(new Error(`Invalid deploy branch '${branch}': branch names can't start with '-'.`));
      return;
    }
    execFile("git", ["checkout", branch], { cwd }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(stderr || err.message));
        return;
      }
      resolve();
    });
  });
}

export function getShortCommit(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--short", "HEAD"], { cwd }, (err, stdout) => resolve(err ? undefined : stdout.trim()));
  });
}
