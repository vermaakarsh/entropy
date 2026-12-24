#!/usr/bin/env node
/**
 * Layer 0 deterministic gate. Zero dependencies.
 *
 *   node scripts/gate.mjs init [--cwd <dir>] [--force]
 *   node scripts/gate.mjs run  [--cwd <dir>] [--base <ref>] [--baseline <file>]
 *                              [--json] [--draft] [--no-baseline-run]
 *
 * Exit: 0 PASS | 1 FAIL/TIMEOUT_FAIL | 2 ERROR/INCONCLUSIVE | 3 BASE_RED
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT = { PASS: 0, FAIL: 1, ERROR: 2, BASE_RED: 3 };

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MIN_COUNT = 1;

const LOCKFILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "Pipfile.lock",
  "composer.lock",
]);

const GENERATED_HINTS = [
  "/generated/",
  "/__generated__/",
  ".generated.",
  "/vendor/",
  "/node_modules/",
  "/dist/",
  "/target/",
  ".snap",
  ".pb.go",
  "_generated.",
];

const SECRET_PATTERNS = [
  { code: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { code: "private-key", re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/ },
  { code: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { code: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { code: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { code: "generic-secret", re: /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"][^'"]{8,}['"]/i },
];

const SUPPRESSION_PATTERNS = [
  { code: "ts-ignore", re: /@ts-ignore\b/ },
  { code: "ts-nocheck", re: /@ts-nocheck\b/ },
  { code: "ts-expect-error", re: /@ts-expect-error\b/ },
  { code: "eslint-disable", re: /eslint-disable(?:-next-line|-line)?\b/ },
  { code: "ts-any", re: /(?::\s*any\b|\bas\s+any\b)/ },
  { code: "py-noqa", re: /#\s*noqa\b/ },
  { code: "py-type-ignore", re: /#\s*type:\s*ignore\b/ },
  { code: "rust-allow", re: /#!?\[allow\(/ },
  { code: "go-nolint", re: /\/\/nolint\b/ },
];

export function parseArgs(argv) {
  const out = {
    cmd: null,
    cwd: process.cwd(),
    json: false,
    draft: false,
    force: false,
    base: null,
    baseline: null,
    baselineRun: true,
  };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith("-")) out.cmd = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => rest[++i];
    if (a === "--cwd") out.cwd = resolve(next());
    else if (a === "--json") out.json = true;
    else if (a === "--draft") out.draft = true;
    else if (a === "--force") out.force = true;
    else if (a === "--base") out.base = next();
    else if (a === "--baseline") out.baseline = resolve(next());
    else if (a === "--no-baseline-run") out.baselineRun = false;
    else if (a === "--help" || a === "-h") out.help = true;
    else out.unknown = (out.unknown || []).concat(a);
  }
  return out;
}

export function safeRef(ref) {
  if (typeof ref !== "string" || !ref || ref.startsWith("-") || !/^[A-Za-z0-9._\/-]+$/.test(ref)) {
    const err = new Error("bad_config: unsafe git ref");
    err.code = "bad_config";
    throw err;
  }
  return ref;
}

function exists(root, rel) {
  return existsSync(join(root, rel));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function whichSync(bin, cwd) {
  try {
    const out = execFileSync("which", [bin], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.trim() || null;
  } catch {
    return existsSync(bin) ? bin : null;
  }
}

function findUp(start, rel) {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, rel);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function detectPackageManager(root, pkg) {
  if (pkg?.packageManager) {
    const name = String(pkg.packageManager).split("@")[0];
    if (["npm", "pnpm", "yarn", "bun"].includes(name)) return name;
  }
  if (exists(root, "bun.lock") || exists(root, "bun.lockb")) return "bun";
  if (exists(root, "pnpm-lock.yaml")) return "pnpm";
  if (exists(root, "yarn.lock")) return "yarn";
  if (exists(root, "package-lock.json")) return "npm";
  return "npm";
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "vendor",
  "dist",
  "evals",
  "fixtures",
  ".entropy",
]);

function countFiles(root, predicate) {
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (predicate(path, entry.name)) n++;
    }
  }
  return n;
}

function workspaceDirs(root, pkg) {
  const dirs = [root];
  const ws = pkg?.workspaces;
  const patterns = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.includes("..")) continue;
    if (pattern.endsWith("/*")) {
      const parent = join(root, pattern.slice(0, -2));
      if (!existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(join(parent, entry.name));
      }
    } else if (!pattern.includes("*")) {
      const path = join(root, pattern);
      if (existsSync(path)) dirs.push(path);
    }
  }
  return dirs;
}

function resolveTsc(root) {
  const local = join(root, "node_modules", ".bin", "tsc");
  if (existsSync(local)) return local;
  const hoisted = findUp(root, join("node_modules", ".bin", "tsc"));
  if (hoisted) return hoisted;
  return whichSync("tsc", root);
}

export function discover(root) {
  const checks = [];
  const languages = [];
  const pkgPath = join(root, "package.json");
  const pkg = existsSync(pkgPath) ? readJson(pkgPath) : null;

  if (pkg) {
    languages.push("node");
    const pm = detectPackageManager(root, pkg);
    const testScript = pkg.scripts?.test;
    if (typeof testScript === "string" && /\bnode\s+--test\b/.test(testScript)) {
      const extra = testScript
        .replace(/^.*?\bnode\s+--test\b/, "")
        .trim()
        .split(/\s+/)
        .filter((t) => t && t !== "--test-reporter=tap" && !t.startsWith("--test-reporter"));
      checks.push({
        id: "node-test",
        kind: "test",
        argv: ["node", "--test", "--test-reporter=tap", ...extra],
        parser: "node-test-tap",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    } else if (typeof testScript === "string" && testScript.trim()) {
      checks.push({
        id: "node-test",
        kind: "test",
        argv: pm === "npm" ? ["npm", "test"] : [pm, "test"],
        parser: "node-test-loose",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    } else {
      checks.push({
        id: "node-test",
        kind: "test",
        argv: ["node", "--test", "--test-reporter=tap"],
        parser: "node-test-tap",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    }

    const typed = workspaceDirs(root, pkg).some((d) => existsSync(join(d, "tsconfig.json")));
    if (typed) {
      const tsc = resolveTsc(root) || "tsc";
      checks.push({
        id: "tsc",
        kind: "typecheck",
        argv: [tsc, "--noEmit", "--pretty", "false"],
        parser: "file-count",
        count_glob: "ts",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    }
  }

  const pythonMarkers =
    exists(root, "pyproject.toml") ||
    exists(root, "pytest.ini") ||
    exists(root, "setup.cfg") ||
    exists(root, "requirements.txt") ||
    exists(root, "setup.py") ||
    exists(root, "src") && countFiles(join(root, "src"), (_p, name) => name.endsWith(".py")) > 0 ||
    exists(root, "tests") && countFiles(join(root, "tests"), (_p, name) => name.endsWith(".py")) > 0 ||
    readdirSync(root).some((name) => name.endsWith(".py"));
  if (pythonMarkers) {
    languages.push("python");
    const pyproject = exists(root, "pyproject.toml") ? readFileSync(join(root, "pyproject.toml"), "utf8") : "";
    // Only the repo's own files decide. A tool found on PATH would make the same
    // commit pass on one machine and fail on another.
    const requirements = readdirSync(root)
      .filter((name) => /^requirements.*\.txt$/.test(name))
      .map((name) => readFileSync(join(root, name), "utf8"))
      .join("\n");
    const wantsPytest =
      exists(root, "pytest.ini") ||
      exists(root, "conftest.py") ||
      exists(root, "tests/conftest.py") ||
      /\bpytest\b/.test(pyproject) ||
      /^\s*pytest\b/m.test(requirements);
    if (wantsPytest) {
      checks.push({
        id: "pytest",
        kind: "test",
        argv: ["python3", "-m", "pytest", "-q"],
        parser: "pytest",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    } else {
      checks.push({
        id: "unittest",
        kind: "test",
        argv: ["python3", "-m", "unittest", "discover", "-v"],
        parser: "unittest",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    }
    if (exists(root, "ruff.toml") || exists(root, ".ruff.toml") || /\[tool\.ruff/.test(pyproject)) {
      checks.push({
        id: "ruff",
        kind: "lint",
        argv: ["ruff", "check", "."],
        parser: "file-count",
        count_glob: "py",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    }
    if (exists(root, "mypy.ini") || /\[tool\.mypy/.test(pyproject)) {
      checks.push({
        id: "mypy",
        kind: "typecheck",
        argv: ["mypy", "."],
        parser: "file-count",
        count_glob: "py",
        timeout_ms: DEFAULT_TIMEOUT_MS,
        required: true,
      });
    }
  }

  if (exists(root, "go.mod")) {
    languages.push("go");
    const vendor = exists(root, "vendor");
    const mod = vendor ? ["-mod=vendor"] : [];
    checks.push({
      id: "go-test",
      kind: "test",
      argv: ["go", "test", "-json", "-count=1", ...mod, "./..."],
      parser: "go-test-json",
      timeout_ms: DEFAULT_TIMEOUT_MS,
      required: true,
    });
    checks.push({
      id: "go-vet",
      kind: "lint",
      argv: ["go", "vet", ...mod, "./..."],
      parser: "file-count",
      count_glob: "go",
      timeout_ms: DEFAULT_TIMEOUT_MS,
      required: true,
    });
    checks.push({
      id: "gofmt",
      kind: "format",
      argv: ["gofmt", "-l", "."],
      parser: "gofmt",
      timeout_ms: DEFAULT_TIMEOUT_MS,
      required: true,
    });
  }

  if (exists(root, "Cargo.toml")) {
    languages.push("rust");
    checks.push({
      id: "cargo-test",
      kind: "test",
      argv: ["cargo", "test"],
      parser: "cargo-test",
      timeout_ms: DEFAULT_TIMEOUT_MS,
      required: true,
    });
    checks.push({
      id: "clippy",
      kind: "lint",
      argv: ["cargo", "clippy", "--message-format=json", "--all-targets"],
      parser: "clippy-json",
      baseline: true,
      diff_scoped: true,
      timeout_ms: DEFAULT_TIMEOUT_MS,
      required: true,
    });
    checks.push({
      id: "rustfmt",
      kind: "format",
      argv: ["cargo", "fmt", "--all", "--", "--check"],
      parser: "file-count",
      count_glob: "rs",
      baseline: true,
      diff_scoped: true,
      timeout_ms: DEFAULT_TIMEOUT_MS,
      required: true,
    });
  }

  return {
    version: 1,
    min_count: DEFAULT_MIN_COUNT,
    timeouts: { default_ms: DEFAULT_TIMEOUT_MS },
    languages,
    generated_allowlist: [
      "**/package-lock.json",
      "**/yarn.lock",
      "**/pnpm-lock.yaml",
      "**/bun.lock",
      "**/bun.lockb",
      "**/Cargo.lock",
      "**/go.sum",
      "**/*.snap",
      "**/generated/**",
      "**/__generated__/**",
      "**/vendor/**",
      "**/fixtures/**",
      "**/*.generated.*",
    ],
    lockfile_allowlist: [...LOCKFILES],
    checks,
    diff_checks: {
      secrets: true,
      suppressions: true,
      max_lines_warn: 1000,
    },
  };
}

export function validateConfig(config) {
  if (!config || typeof config !== "object") throw Object.assign(new Error("bad_config: not an object"), { code: "bad_config" });
  if (!Array.isArray(config.checks)) throw Object.assign(new Error("bad_config: checks missing"), { code: "bad_config" });
  if (!Number.isFinite(config.min_count) || config.min_count < 1) {
    throw Object.assign(new Error("bad_config: min_count"), { code: "bad_config" });
  }
  for (const check of config.checks) {
    if (!check.id || !Array.isArray(check.argv) || check.argv.length === 0) {
      throw Object.assign(new Error("bad_config: check argv"), { code: "bad_config" });
    }
    if (check.argv.some((a) => typeof a !== "string")) {
      throw Object.assign(new Error("bad_config: argv must be strings"), { code: "bad_config" });
    }
  }
  return config;
}

export function killGroup(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }, 400).unref?.();
}

export function sanitizedEnv(extra) {
  const env = { ...process.env, ...(extra || {}) };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_CHANNEL_FD;
  return env;
}

export function runArgv(argv, { cwd, timeoutMs, env } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: sanitizedEnv(env),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({
        code: err.code === "ENOENT" ? 127 : 1,
        stdout: "",
        stderr: String(err.message || err),
        timedOut: false,
        missing: err.code === "ENOENT",
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs || DEFAULT_TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        code: err.code === "ENOENT" ? 127 : 1,
        stdout,
        stderr: stderr + String(err.message || err),
        timedOut,
        missing: err.code === "ENOENT",
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? 1,
        stdout,
        stderr,
        timedOut,
        missing: false,
      });
    });
  });
}

export function parseExamined(parser, result, root, check) {
  const text = `${result.stdout}\n${result.stderr}`;
  if (parser === "node-test-tap") {
    const tests = Number((text.match(/# tests (\d+)/) || [])[1] || 0);
    const skipped = Number((text.match(/# skipped (\d+)/) || [])[1] || 0);
    const todo = Number((text.match(/# todo (\d+)/) || [])[1] || 0);
    return { examined: tests, skipped, ineffective: tests === 0 || tests === skipped + todo };
  }
  if (parser === "node-test-loose") {
    const tap = parseExamined("node-test-tap", result, root, check);
    if (tap.examined > 0) return tap;
    const m = text.match(/(\d+)\s+(?:passing|passed|tests?)/i);
    const examined = m ? Number(m[1]) : 0;
    return { examined, skipped: 0, ineffective: examined === 0 };
  }
  if (parser === "pytest") {
    const collected = text.match(/collected (\d+) items?/);
    const passed = Number((text.match(/(\d+) passed/) || [])[1] || 0);
    const failed = Number((text.match(/(\d+) failed/) || [])[1] || 0);
    const skipped = Number((text.match(/(\d+) skipped/) || [])[1] || 0);
    const examined = collected ? Number(collected[1]) : passed + failed + skipped;
    return { examined, skipped, ineffective: examined === 0 || examined === skipped };
  }
  if (parser === "unittest") {
    const ran = Number((text.match(/Ran (\d+) tests?/) || [])[1] || 0);
    const skipped = Number((text.match(/skipped=(\d+)/) || [])[1] || 0);
    return { examined: ran, skipped, ineffective: ran === 0 || ran === skipped };
  }
  if (parser === "go-test-json") {
    let examined = 0;
    let skipped = 0;
    for (const line of result.stdout.split(/\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.Test && (ev.Action === "pass" || ev.Action === "fail" || ev.Action === "skip")) {
          examined++;
          if (ev.Action === "skip") skipped++;
        }
      } catch {
        /* ignore non-json */
      }
    }
    return { examined, skipped, ineffective: examined === 0 || examined === skipped };
  }
  if (parser === "cargo-test") {
    const running = [...text.matchAll(/running (\d+) tests?/g)].reduce((n, m) => n + Number(m[1]), 0);
    return { examined: running, skipped: 0, ineffective: running === 0 };
  }
  if (parser === "gofmt") {
    const examined = countFiles(root, (_p, name) => name.endsWith(".go"));
    const dirty = result.stdout.split(/\n/).map((s) => s.trim()).filter(Boolean);
    return { examined, skipped: 0, ineffective: examined === 0, findings: dirty.map((path) => ({ path, message: "unformatted", code: "gofmt" })) };
  }
  if (parser === "clippy-json") {
    let examined = 0;
    const findings = [];
    for (const line of result.stdout.split(/\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.reason === "compiler-message") {
          examined++;
          const msg = ev.message;
          if (msg && (msg.level === "error" || msg.level === "warning")) {
            const span = msg.spans?.[0];
            findings.push({
              path: span?.file_name || "",
              message: msg.message || "",
              code: msg.code?.code || msg.level,
            });
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (examined === 0) examined = countFiles(root, (_p, name) => name.endsWith(".rs"));
    return { examined, skipped: 0, ineffective: examined === 0, findings };
  }
  if (parser === "file-count") {
    const glob = check.count_glob;
    const examined = countFiles(root, (_p, name) => {
      if (glob === "ts") return name.endsWith(".ts") || name.endsWith(".tsx");
      if (glob === "py") return name.endsWith(".py");
      if (glob === "go") return name.endsWith(".go");
      if (glob === "rs") return name.endsWith(".rs");
      return true;
    });
    return { examined, skipped: 0, ineffective: examined === 0 };
  }
  if (parser === "always-one") {
    return { examined: 1, skipped: 0, ineffective: false };
  }
  return { examined: 0, skipped: 0, ineffective: true };
}

export function stableFailureMessage(ran) {
  const text = `${ran.stdout || ""}\n${ran.stderr || ""}`;
  const failed = [...text.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
  if (failed.length) return `failed: ${failed.join(", ")}`;
  const trimmed = text.replace(/(?:\/|[A-Za-z]:\\)[^\s'"]+/g, "<path>").replace(/\s+/g, " ").trim();
  return trimmed.slice(0, 200) || `exit ${ran.code}`;
}

export function fingerprintFinding(finding) {
  const norm = [
    finding.check || "",
    finding.path || "",
    finding.code || "",
    String(finding.message || "")
      .replace(/(?:\/|[A-Za-z]:\\)[^\s'"]+/g, "<path>")
      .replace(/\d+/g, "#")
      .replace(/\s+/g, " ")
      .trim(),
  ].join("|");
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function readConfig({ cwd, base }) {
  if (base) {
    const ref = safeRef(base);
    try {
      const text = git(cwd, ["show", `${ref}:.entropy/gate.json`]);
      return validateConfig(JSON.parse(text));
    } catch (err) {
      const wrapped = new Error(`bad_config: cannot read base gate.json (${err.message})`);
      wrapped.code = "bad_config";
      throw wrapped;
    }
  }
  const path = join(cwd, ".entropy", "gate.json");
  if (!existsSync(path)) {
    const err = new Error("bad_config: missing .entropy/gate.json");
    err.code = "bad_config";
    throw err;
  }
  return validateConfig(readJson(path));
}

function isAllowlistedPath(rel, config) {
  const posix = rel.split(sep).join("/");
  const base = posix.split("/").pop();
  if (LOCKFILES.has(base) || (config.lockfile_allowlist || []).includes(base)) return true;
  if (GENERATED_HINTS.some((h) => posix.includes(h) || posix.endsWith(h))) return true;
  if (posix.includes("/fixtures/") || posix.startsWith("fixtures/") || posix.includes("/evals/fixtures/")) return true;
  if (posix.startsWith("target/") || posix.includes("/target/")) return true;
  if (posix.startsWith("node_modules/") || posix.includes("/node_modules/")) return true;
  if (posix.endsWith(".lock")) return true;
  return false;
}

function isIgnoredDiffPath(rel) {
  const posix = rel.split(sep).join("/");
  return (
    posix.startsWith("target/") ||
    posix.includes("/target/") ||
    posix.startsWith("node_modules/") ||
    posix.includes("/node_modules/") ||
    posix.startsWith(".git/") ||
    posix.includes("/.git/")
  );
}

function readTextIfSafe(abs) {
  if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  const buf = readFileSync(abs);
  if (buf.includes(0)) return null;
  return buf.toString("utf8");
}

function isHandwrittenSource(rel) {
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift)$/.test(rel);
}

function looksGenerated(root, rel) {
  const path = join(root, rel);
  if (!existsSync(path) || !statSync(path).isFile()) return false;
  try {
    const head = readFileSync(path, "utf8").slice(0, 400);
    return /@generated|Code generated|AUTO-GENERATED|automatically generated/i.test(head);
  } catch {
    return false;
  }
}

export function collectDiff(cwd, base) {
  const files = [];
  const addedLines = [];
  try {
    let nameArgs;
    let diffArgs;
    if (base) {
      const ref = safeRef(base);
      nameArgs = ["diff", "--name-only", `${ref}...HEAD`];
      diffArgs = ["diff", "-U0", `${ref}...HEAD`];
    } else {
      nameArgs = ["diff", "--name-only", "HEAD"];
      diffArgs = ["diff", "-U0", "HEAD"];
    }
    const names = git(cwd, nameArgs)
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    files.push(...names.filter((name) => !isIgnoredDiffPath(name)));
    const diff = git(cwd, diffArgs);
    let current = null;
    for (const line of diff.split("\n")) {
      if (line.startsWith("+++ b/")) current = line.slice(6);
      else if (line.startsWith("+") && !line.startsWith("+++") && current && !isIgnoredDiffPath(current)) {
        addedLines.push({ path: current, text: line.slice(1) });
      }
    }
    if (!base) {
      const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"])
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const path of untracked) {
        if (isIgnoredDiffPath(path)) continue;
        files.push(path);
        const text = readTextIfSafe(join(cwd, path));
        if (text == null) continue;
        for (const line of text.split("\n")) addedLines.push({ path, text: line });
      }
    }
  } catch {
    return { files: [], addedLines: [], git: false };
  }
  return { files: [...new Set(files)], addedLines, git: true };
}

export function runDiffChecks(cwd, config, base) {
  const findings = [];
  const warnings = [];
  const diff = collectDiff(cwd, base);
  const examined = diff.addedLines.length + diff.files.length;
  if (config.diff_checks?.secrets !== false) {
    for (const row of diff.addedLines) {
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(row.text)) {
          findings.push({
            check: "diff-secrets",
            path: row.path,
            code: pat.code,
            message: "secret pattern on added line",
          });
        }
      }
    }
  }
  if (config.diff_checks?.suppressions !== false) {
    for (const row of diff.addedLines) {
      if (!isHandwrittenSource(row.path) && !/\.(?:md|txt|yml|yaml|toml)$/.test(row.path)) continue;
      for (const pat of SUPPRESSION_PATTERNS) {
        if (pat.re.test(row.text)) {
          findings.push({
            check: "diff-suppressions",
            path: row.path,
            code: pat.code,
            message: "new lint or type suppression",
          });
        }
      }
    }
  }
  const maxLines = config.diff_checks?.max_lines_warn ?? 1000;
  for (const rel of diff.files) {
    if (!isHandwrittenSource(rel)) continue;
    if (isAllowlistedPath(rel, config)) continue;
    if (looksGenerated(cwd, rel)) continue;
    const abs = join(cwd, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const lines = readFileSync(abs, "utf8").split(/\n/).length;
    if (lines > maxLines) {
      warnings.push({
        check: "diff-size",
        path: rel,
        code: "max-lines",
        message: `hand-written source has ${lines} lines`,
      });
    }
  }
  return { findings, warnings, examined, git: diff.git };
}

function loadBaselineFile(path) {
  if (!path) return null;
  return readJson(path);
}

async function runChecksOnTree(cwd, config) {
  const results = [];
  for (const check of config.checks) {
    const timeoutMs = check.timeout_ms || config.timeouts?.default_ms || DEFAULT_TIMEOUT_MS;
    const started = Date.now();
    const ran = await runArgv(check.argv, { cwd, timeoutMs });
    const duration_ms = Date.now() - started;
    if (ran.missing || ran.code === 127) {
      results.push({
        id: check.id,
        status: "ERROR",
        reason: "tool_missing",
        examined: 0,
        duration_ms,
        findings: [],
        stdout: ran.stdout,
        stderr: ran.stderr,
      });
      continue;
    }
    if (ran.timedOut) {
      results.push({
        id: check.id,
        status: "TIMEOUT",
        reason: "timeout",
        examined: 0,
        duration_ms,
        findings: [],
        stdout: ran.stdout,
        stderr: ran.stderr,
      });
      continue;
    }
    const parsed = parseExamined(check.parser, ran, cwd, check);
    const min = check.min_count ?? config.min_count ?? DEFAULT_MIN_COUNT;
    if (parsed.ineffective || parsed.examined < min) {
      results.push({
        id: check.id,
        status: "ERROR",
        reason: "no_units",
        examined: parsed.examined,
        duration_ms,
        findings: [],
        stdout: ran.stdout,
        stderr: ran.stderr,
      });
      continue;
    }
    const findings = [...(parsed.findings || [])];
    let failed = ran.code !== 0;
    if (check.parser === "gofmt" && (parsed.findings || []).length) failed = true;
    if (check.parser === "clippy-json" && (parsed.findings || []).length) failed = true;
    if (failed && findings.length === 0) {
      findings.push({
        check: check.id,
        path: "",
        code: `exit-${ran.code}`,
        message: stableFailureMessage(ran),
      });
    }
    for (const f of findings) f.check = f.check || check.id;
    results.push({
      id: check.id,
      status: failed ? "FAIL" : "PASS",
      reason: failed ? "check_failed" : "ok",
      examined: parsed.examined,
      duration_ms,
      findings,
      stdout: ran.stdout,
      stderr: ran.stderr,
    });
  }
  return results;
}

function summarizeFindings(checkResults, diff) {
  const findings = [];
  for (const check of checkResults) {
    for (const f of check.findings || []) {
      const item = { ...f, check: f.check || check.id };
      item.fingerprint = fingerprintFinding(item);
      findings.push(item);
    }
  }
  for (const f of diff.findings) {
    const item = { ...f };
    item.fingerprint = fingerprintFinding(item);
    findings.push(item);
  }
  return findings;
}

async function computeBaseline(cwd, base, config) {
  const ref = safeRef(base);
  const dir = mkdtempSync(join(tmpdir(), "entropy-base-"));
  try {
    git(cwd, ["worktree", "add", "--detach", dir, ref]);
    const results = await runChecksOnTree(dir, config);
    const diff = { findings: [], warnings: [], examined: 0 };
    const findings = summarizeFindings(results, diff);
    const checks = {};
    for (const r of results) checks[r.id] = { status: r.status, examined: r.examined };
    const failed = results.some((r) => r.status === "FAIL" || r.status === "TIMEOUT" || r.status === "ERROR");
    return { findings, checks, failed, results };
  } finally {
    try {
      git(cwd, ["worktree", "remove", "--force", dir]);
    } catch {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export async function runGate(options) {
  const cwd = options.cwd;
  let config;
  try {
    config = readConfig({ cwd, base: options.base });
  } catch (err) {
    return {
      verdict: "ERROR",
      reason: err.code || "bad_config",
      exit_code: EXIT.ERROR,
      checks: [],
      findings: [],
      warnings: [],
      message: err.message,
    };
  }

  if (config.checks.length === 0) {
    return {
      verdict: "ERROR",
      reason: "no_units",
      exit_code: EXIT.ERROR,
      checks: [],
      findings: [],
      warnings: [],
      message: "gate.json lists no checks",
    };
  }

  let baseline = null;
  if (options.baseline) {
    baseline = loadBaselineFile(options.baseline);
  } else if (options.base && options.baselineRun !== false) {
    try {
      baseline = await computeBaseline(cwd, options.base, config);
    } catch (err) {
      return {
        verdict: "BASE_RED",
        reason: "base_unreadable",
        exit_code: EXIT.BASE_RED,
        checks: [],
        findings: [],
        warnings: [],
        message: err.message,
      };
    }
  }

  const checkResults = await runChecksOnTree(cwd, config);
  const diff = runDiffChecks(cwd, config, options.base);
  const findings = summarizeFindings(checkResults, diff);

  const baselinePrints = new Set((baseline?.findings || []).map((f) => f.fingerprint || fingerprintFinding(f)));
  const newFindings = findings.filter((f) => !baselinePrints.has(f.fingerprint));
  const legacyFindings = findings.filter((f) => baselinePrints.has(f.fingerprint));

  const timeouts = checkResults.filter((c) => c.status === "TIMEOUT");
  const errors = checkResults.filter((c) => c.status === "ERROR");
  const fails = checkResults.filter((c) => c.status === "FAIL");

  let verdict = "PASS";
  let reason = "ok";
  let exit_code = EXIT.PASS;

  if (errors.length) {
    verdict = "ERROR";
    reason = errors[0].reason;
    exit_code = EXIT.ERROR;
  }

  for (const t of timeouts) {
    const baseStatus = baseline?.checks?.[t.id]?.status;
    if (baseStatus === "PASS") {
      t.status = "TIMEOUT_FAIL";
      t.reason = "timeout_fail";
      if (exit_code === EXIT.PASS) {
        verdict = "TIMEOUT_FAIL";
        reason = "timeout_fail";
        exit_code = EXIT.FAIL;
      }
    } else if (exit_code !== EXIT.ERROR) {
      verdict = "ERROR";
      reason = "timeout";
      exit_code = EXIT.ERROR;
    }
  }

  if (baseline && fails.length) {
    for (const check of fails) {
      const checkFindings = findings.filter((f) => f.check === check.id);
      const novel = checkFindings.filter((f) => !baselinePrints.has(f.fingerprint));
      if (checkFindings.length > 0 && novel.length === 0) {
        check.status = "PASS";
        check.reason = "legacy";
      }
    }
  }

  const remainingFails = checkResults.filter((c) => c.status === "FAIL");
  if (
    exit_code === EXIT.PASS &&
    (remainingFails.length || newFindings.some((f) => f.check?.startsWith("diff-") && f.check !== "diff-size"))
  ) {
    verdict = "FAIL";
    reason = "check_failed";
    exit_code = EXIT.FAIL;
  }

  if (exit_code === EXIT.PASS && remainingFails.length === 0 && newFindings.length && baseline) {
    const blocking = newFindings.filter((f) => f.check !== "diff-size");
    if (blocking.length) {
      verdict = "FAIL";
      reason = "new_findings";
      exit_code = EXIT.FAIL;
    }
  }

  if (
    options.base &&
    baseline?.failed &&
    !(baseline.findings || []).length &&
    !options.baseline
  ) {
    // base failed and produced no fingerprints to subtract
    if (remainingFails.length || errors.length) {
      verdict = "BASE_RED";
      reason = "base_red";
      exit_code = EXIT.BASE_RED;
    }
  }

  if (
    options.base &&
    !baseline &&
    options.baselineRun === false &&
    (fails.length || errors.length)
  ) {
    verdict = "BASE_RED";
    reason = "base_red_unbaselined";
    exit_code = EXIT.BASE_RED;
  }

  if (options.draft && (exit_code === EXIT.FAIL)) {
    exit_code = EXIT.PASS;
  }

  return {
    verdict,
    reason,
    exit_code,
    draft: !!options.draft,
    checks: checkResults.map(({ stdout, stderr, ...rest }) => rest),
    findings: newFindings,
    legacy_findings: legacyFindings,
    warnings: diff.warnings,
    examined_diff: diff.examined,
  };
}

export async function initGate({ cwd, force }) {
  const destDir = join(cwd, ".entropy");
  const dest = join(destDir, "gate.json");
  if (existsSync(dest) && !force) {
    const err = new Error("gate.json already exists; pass --force to overwrite");
    err.code = "exists";
    throw err;
  }
  const config = discover(cwd);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(dest, `${JSON.stringify(config, null, 2)}\n`);
  return { path: dest, config };
}

function printHelp() {
  console.log(`gate.mjs — Layer 0 deterministic gate

  node scripts/gate.mjs init [--cwd <dir>] [--force]
  node scripts/gate.mjs run  [--cwd <dir>] [--base <ref>] [--baseline <file>]
                             [--json] [--draft] [--no-baseline-run]

Exit codes: 0 PASS, 1 FAIL/TIMEOUT_FAIL, 2 ERROR/INCONCLUSIVE, 3 BASE_RED
`);
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || !args.cmd) {
    printHelp();
    return args.help ? 0 : 2;
  }
  if (args.unknown) {
    console.error(`unknown arguments: ${args.unknown.join(" ")}`);
    return 2;
  }
  if (args.cmd === "init") {
    try {
      const result = await initGate({ cwd: args.cwd, force: args.force });
      if (args.json) console.log(JSON.stringify(result.config, null, 2));
      else console.log(`wrote ${relative(process.cwd(), result.path) || result.path}`);
      return 0;
    } catch (err) {
      console.error(err.message);
      return 2;
    }
  }
  if (args.cmd === "run") {
    const report = await runGate(args);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`gate: ${report.verdict} (${report.reason}) exit ${report.exit_code}`);
      for (const c of report.checks) {
        console.log(`  ${c.id}: ${c.status} examined=${c.examined} ${c.reason}`);
      }
      for (const w of report.warnings) console.log(`  WARN ${w.path}: ${w.message}`);
      for (const f of report.findings) console.log(`  FINDING ${f.check} ${f.path} ${f.code}`);
    }
    return report.exit_code;
  }
  console.error(`unknown command: ${args.cmd}`);
  return 2;
}

const isDirect = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main().then((code) => process.exit(code));
}
