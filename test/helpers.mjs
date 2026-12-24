import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function tmpDir(prefix = "entropy-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function initGit(cwd) {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "dev@example.test"]);
  git(cwd, ["config", "user.name", "Entropy Test"]);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "init", "--allow-empty"]);
}

export function copyFixture(name) {
  const dest = tmpDir(`fx-${name}-`);
  cpSync(join(REPO_ROOT, "evals", "fixtures", name), dest, { recursive: true });
  return dest;
}

export function write(cwd, rel, text) {
  const path = join(cwd, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function runNode(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: err.stdout?.toString?.() || "",
      stderr: err.stderr?.toString?.() || "",
    };
  }
}
