#!/usr/bin/env node
/**
 * Deterministic gate for one change. No dependencies, no model.
 *
 *   gate.mjs init   [--cwd <dir>] [--force]
 *   gate.mjs run    [--cwd <dir>] [--base <ref>] [--json] [--advise]
 *   gate.mjs review [--cwd <dir>] [--start | --record <file>] [--bar <text>] [--owner <words>] [--body <file>]
 *
 * Exit: 0 PASS | 1 FAIL | 2 ERROR, could not decide | 3 BASE_RED, cannot compare
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RULES, compileRepoRules, git, isSource, isTestFile, readChange, scanLines } from "./rules.mjs";
import { reviewMain } from "./review.mjs";

export const EXIT = { PASS: 0, FAIL: 1, ERROR: 2, BASE_RED: 3 };
const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = ".entropy/gate.json";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_LINES = 1000;
// Files the gate and its review write. They never count as part of the change under test.
const LEDGERS = [".entropy/review.jsonl", ".entropy/climb.tsv"];

export const bad = (code, message) => Object.assign(new Error(message), { code });

// ---------------------------------------------------------------- configuration

const CONFIG_KEYS = new Set(["version", "min_count", "timeouts", "checks", "rules", "known_safe", "setup", "advisor"]);
const CHECK_KEYS = new Set(["id", "kind", "argv", "parser", "timeout_ms", "min_count", "count_glob"]);
const RETIRED = new Set(["languages", "generated_allowlist", "lockfile_allowlist", "diff_checks", "required", "baseline", "diff_scoped"]);
const PARSERS = new Set(["node-test", "node-test-tap", "node-test-loose", "pytest", "unittest", "go-test-json", "cargo-test", "gofmt", "clippy-json", "file-count", "exit-code", "always-one"]);

export function validateConfig(config) {
  const fail = (why) => {
    throw bad("bad_config", `gate.json: ${why}`);
  };
  const isArgv = (v) => Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === "string");
  if (!config || typeof config !== "object") fail("not an object");
  const retired = [];
  const known = (object, keys, where) => {
    for (const key of Object.keys(object)) {
      if (RETIRED.has(key)) retired.push(key);
      else if (!keys.has(key)) fail(`unknown setting "${key}"${where}`);
    }
  };
  known(config, CONFIG_KEYS, "");
  if (!Array.isArray(config.checks) || config.checks.length === 0) fail("lists no checks");
  const min = config.min_count ?? 1;
  if (!Number.isInteger(min) || min < 1) fail("min_count must be a whole number of 1 or more");
  const ids = new Set();
  for (const check of config.checks) {
    if (!check?.id || ids.has(check.id)) fail(`every check needs its own id (${check?.id || "missing"})`);
    ids.add(check.id);
    known(check, CHECK_KEYS, ` in check "${check.id}"`);
    if (!isArgv(check.argv)) fail(`check "${check.id}" needs argv as a list of strings`);
    if (!PARSERS.has(check.parser)) fail(`check "${check.id}" has an unknown parser "${check.parser}"`);
  }
  for (const key of ["setup", "advisor"]) if (config[key] !== undefined && !isArgv(config[key])) fail(`${key} must be a list of strings`);
  return { ...config, min_count: min, repoRules: compileRepoRules(config.rules), retired: [...new Set(retired)] };
}

// -------------------------------------------------------------------- discovery

const has = (root, ...rel) => rel.some((r) => existsSync(join(root, r)));
const readIf = (root, rel) => (has(root, rel) ? readFileSync(join(root, rel), "utf8") : "");

export function detectPackageManager(root, pkg) {
  const named = String(pkg?.packageManager || "").split("@")[0];
  if (["npm", "pnpm", "yarn", "bun"].includes(named)) return named;
  if (has(root, "bun.lock", "bun.lockb")) return "bun";
  if (has(root, "pnpm-lock.yaml")) return "pnpm";
  if (has(root, "yarn.lock")) return "yarn";
  return "npm";
}

/** Choose checks from committed files only, never from what one machine has installed. */
export function discover(root) {
  const checks = [];
  const add = (id, kind, argv, parser, extra = {}) => checks.push({ id, kind, argv, parser, ...extra });
  const pkg = has(root, "package.json") ? JSON.parse(readIf(root, "package.json")) : null;
  if (pkg) {
    const pm = detectPackageManager(root, pkg);
    const scripts = pkg.scripts || {};
    const own = (name) => (name === "test" ? [pm, "test"] : [pm, "run", name]);
    const plain = /^node --test((?: --test-reporter=tap)?(?: [\w./-]+)*)$/.exec((scripts.test || "").trim());
    if (plain) {
      const files = plain[1].split(" ").filter((t) => t && !t.startsWith("--"));
      add("test", "test", ["node", "--test", "--test-reporter=tap", ...files], "node-test");
    } else add("test", "test", scripts.test ? own("test") : ["node", "--test", "--test-reporter=tap"], "node-test");
    for (const name of ["lint", "typecheck", "type-check", "build"]) if (scripts[name]) add(name, "command", own(name), "exit-code");
    if (has(root, "tsconfig.json") && !scripts.typecheck && !scripts["type-check"]) {
      add("tsc", "command", ["npx", "--no-install", "tsc", "--noEmit", "--pretty", "false"], "file-count", { count_glob: "ts" });
    }
  }
  const python = has(root, "pyproject.toml", "pytest.ini", "setup.cfg", "requirements.txt", "setup.py") || readdirSync(root).some((n) => n.endsWith(".py"));
  if (python) {
    const project = readIf(root, "pyproject.toml");
    const requirements = readdirSync(root).filter((n) => /^requirements.*\.txt$/.test(n)).map((n) => readIf(root, n)).join("\n");
    if (has(root, "pytest.ini", "conftest.py", "tests/conftest.py") || /\bpytest\b/.test(project) || /^\s*pytest\b/m.test(requirements)) {
      add("pytest", "test", ["python3", "-m", "pytest", "-q", "-rfE"], "pytest");
    } else add("unittest", "test", ["python3", "-m", "unittest", "discover", "-v"], "unittest");
    if (has(root, "ruff.toml", ".ruff.toml") || /\[tool\.ruff/.test(project)) add("ruff", "command", ["ruff", "check", "--output-format=concise", "."], "file-count", { count_glob: "py" });
    if (has(root, "mypy.ini") || /\[tool\.mypy/.test(project)) add("mypy", "command", ["mypy", "."], "file-count", { count_glob: "py" });
  }
  if (has(root, "go.mod")) {
    const mod = has(root, "vendor") ? ["-mod=vendor"] : [];
    add("go-test", "test", ["go", "test", "-json", "-count=1", ...mod, "./..."], "go-test-json");
    add("go-vet", "command", ["go", "vet", ...mod, "./..."], "file-count", { count_glob: "go" });
    add("gofmt", "command", ["gofmt", "-l", "."], "gofmt");
  }
  if (has(root, "Cargo.toml")) {
    add("cargo-test", "test", ["cargo", "test", "--no-fail-fast"], "cargo-test");
    add("clippy", "command", ["cargo", "clippy", "--message-format=json", "--all-targets"], "clippy-json");
    add("rustfmt", "command", ["cargo", "fmt", "--all", "--", "--check"], "file-count", { count_glob: "rs" });
  }
  return { version: 1, min_count: 1, timeouts: { default_ms: DEFAULT_TIMEOUT_MS }, checks, rules: [] };
}

// --------------------------------------------------------------- running checks

export function sanitizedEnv(extra) {
  const env = { ...process.env, ...(extra || {}) };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_CHANNEL_FD;
  return env;
}

export function runArgv(argv, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, input } = {}) {
  return new Promise((done) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: sanitizedEnv(), detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const out = { code: 1, stdout: "", stderr: "", timedOut: false, missing: false };
    const kill = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      out.timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 400).unref();
    }, timeoutMs);
    child.stdout.on("data", (d) => (out.stdout += d));
    child.stderr.on("data", (d) => (out.stderr += d));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("error", (err) => {
      clearTimeout(timer);
      done({ ...out, code: 127, missing: err.code === "ENOENT", stderr: `${out.stderr}${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ ...out, code: code ?? 1, missing: code === 127 });
    });
  });
}

function countFiles(root, extension) {
  const names = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0");
  return names.filter((n) => (extension === "ts" ? /\.tsx?$/ : new RegExp(`\\.${extension}$`)).test(n)).length;
}

const sum = (text, re) => [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);
const first = (text, re) => Number(re.exec(text)?.[1] || 0);
const unique = (names) => [...new Set(names)];

/** How much ran, how much was skipped, and the exact name of each failure (null: no names in the output). */
export function parseOutput(check, ran, root) {
  const text = `${ran.stdout}\n${ran.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
  const located = () => {
    const names = [];
    for (const line of text.split("\n")) {
      const m = /^\s*(?:Diff in )?([\w@./\\-]+\.\w+)[:(]\d+(?:[:,]\d+)?\)?:?\s*(.*)$/.exec(line);
      if (m) names.push(`${m[1]}: ${m[2]}`.trim());
    }
    return names.length ? names : null;
  };
  switch (check.parser) {
    case "node-test":
    case "node-test-tap":
    case "node-test-loose": {
      const total = first(text, /^(?:#|ℹ) tests (\d+)/m) || first(text, /(\d+)\s+(?:passing|passed)\b/i);
      const skipped = first(text, /^(?:#|ℹ) skipped (\d+)/m) + first(text, /^(?:#|ℹ) todo (\d+)/m);
      const names = [];
      const stack = [];
      for (const line of text.split("\n")) {
        const sub = /^( *)# Subtest: (.+)$/.exec(line);
        if (sub) stack.splice(sub[1].length / 4, stack.length, sub[2]);
        const tap = /^( *)not ok \d+ - (.+?)(?: # .*)?$/.exec(line);
        if (tap) names.push([...stack.slice(0, tap[1].length / 4), tap[2]].join(" > "));
        const spec = /^\s*✖ (.+?)(?: \([\d.]+ms\))?$/.exec(line);
        if (spec && spec[1] !== "failing tests:") names.push(spec[1]);
      }
      return { total, skipped, names: names.length ? unique(names) : null };
    }
    case "pytest": {
      const skipped = first(text, /(\d+) skipped/);
      const total = first(text, /(\d+) passed/) + first(text, /(\d+) failed/) + first(text, /(\d+) errors?\b/) + skipped;
      const names = [...text.matchAll(/^(?:FAILED|ERROR) (\S+)/gm)].map((m) => m[1]);
      return { total, skipped, names: names.length ? unique(names) : null };
    }
    case "unittest": {
      const names = [...text.matchAll(/^(?:FAIL|ERROR): (.+)$/gm)].map((m) => m[1]);
      return { total: first(text, /Ran (\d+) tests?/), skipped: first(text, /skipped=(\d+)/), names: names.length ? unique(names) : null };
    }
    case "go-test-json": {
      const seen = { pass: 0, fail: 0, skip: 0 };
      const names = [];
      for (const line of ran.stdout.split("\n")) {
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line);
        if (event.Test && event.Action in seen) seen[event.Action]++;
        if (event.Action === "fail") names.push(event.Test ? `${event.Package} ${event.Test}` : event.Package);
      }
      return { total: seen.pass + seen.fail + seen.skip, skipped: seen.skip, names: names.length ? unique(names) : null };
    }
    case "cargo-test": {
      const names = [...text.matchAll(/^test (.+?) \.\.\. FAILED$/gm)].map((m) => m[1]);
      return { total: sum(text, /^running (\d+) tests?/gm), skipped: sum(text, /(\d+) ignored;/g), names: names.length ? unique(names) : null };
    }
    case "gofmt": {
      const names = ran.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
      return { total: countFiles(root, "go"), estimated: true, skipped: 0, names: names.length ? names : null, failed: names.length > 0 };
    }
    case "clippy-json": {
      const names = [];
      for (const line of ran.stdout.split("\n")) {
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line);
        const m = event.reason === "compiler-message" ? event.message : null;
        if (m && m.spans?.length) names.push(`${m.spans[0].file_name}: ${m.code?.code || m.level}: ${m.message}`);
      }
      return { total: countFiles(root, "rs"), estimated: true, skipped: 0, names: names.length ? names : null, failed: names.length > 0 };
    }
    case "file-count":
      return { total: countFiles(root, check.count_glob), estimated: true, skipped: 0, names: located() };
    default:
      return { total: null, skipped: 0, names: located() };
  }
}

const SETUP_FAULT = /ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ModuleNotFoundError|No module named/;

async function runCheck(check, config, cwd) {
  const started = Date.now();
  const ran = await runArgv(check.argv, { cwd, timeoutMs: check.timeout_ms || config.timeouts?.default_ms });
  const result = { id: check.id, kind: check.kind || "command", argv: check.argv, duration_ms: Date.now() - started };
  const tail = () => `${ran.stdout}\n${ran.stderr}`.trim().split("\n").slice(-6).join("\n");
  if (ran.timedOut) return { ...result, status: "TIMEOUT", reason: "timeout", total: 0, skipped: 0, names: null, tail: tail() };
  if (ran.missing) return { ...result, status: "ERROR", reason: "tool_missing", total: 0, skipped: 0, names: null, tail: `${check.argv[0]} was not found` };
  const parsed = parseOutput(check, ran, cwd);
  const failed = ran.code !== 0 || !!parsed.failed;
  const base = { ...result, total: parsed.total, skipped: parsed.skipped, estimated: !!parsed.estimated, names: failed ? parsed.names : [], setupFault: failed && SETUP_FAULT.test(`${ran.stdout}${ran.stderr}`), tail: failed ? tail() : "" };
  const effective = parsed.total === null ? null : parsed.total - parsed.skipped;
  if (effective !== null && effective < (check.min_count ?? config.min_count) && !(failed && parsed.names)) {
    return { ...base, status: "ERROR", reason: "no_units" };
  }
  return { ...base, status: failed ? "FAIL" : "PASS", reason: failed ? "check_failed" : "ok" };
}

// ------------------------------------------------------------- what is judged

function tryGit(cwd, args) {
  try {
    return git(cwd, args).trim();
  } catch {
    return null;
  }
}

/** The commit this change starts from, found without being told. */
export function resolveBase(cwd, named) {
  if (tryGit(cwd, ["rev-parse", "--verify", "HEAD"]) === null) throw bad("base_unreadable", "no git history here, so there is no base to compare with; commit first");
  if (named !== null && named !== undefined) {
    const commit = named && tryGit(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${named}^{commit}`]);
    if (!commit) throw bad("base_unreadable", `--base ${JSON.stringify(named)} is not a commit in this repository`);
    const start = tryGit(cwd, ["merge-base", commit, "HEAD"]);
    if (!start) throw bad("base_unreadable", `--base ${named} shares no history with HEAD; fetch more history (fetch-depth: 0)`);
    return { ref: named, commit: start };
  }
  const remote = tryGit(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  for (const ref of [remote, "origin/main", "origin/master", "main", "master"].filter(Boolean)) {
    const commit = tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const start = commit && tryGit(cwd, ["merge-base", commit, "HEAD"]);
    if (start) return { ref, commit: start };
  }
  return { ref: "HEAD", commit: git(cwd, ["rev-parse", "HEAD"]).trim() };
}

/** Content hash of tracked files plus the given untracked ones; ledgers are left out. */
export function treeId(cwd, untracked) {
  const extra = untracked ?? git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), "entropy-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    git(cwd, ["read-tree", "HEAD"], { env });
    git(cwd, ["add", "-u", "--", ":/"], { env });
    const present = extra.filter((p) => existsSync(join(cwd, p)));
    if (present.length) git(cwd, ["add", "--", ...present], { env });
    git(cwd, ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...LEDGERS], { env });
    return git(cwd, ["write-tree"], { env }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readRules(cwd, base) {
  const fromBase = tryGit(cwd, ["show", `${base.commit}:${CONFIG}`]);
  const parse = (text, where) => {
    try {
      return validateConfig(JSON.parse(text));
    } catch (err) {
      throw bad(err.code || "bad_config", `${where}: ${err.message}`);
    }
  };
  if (fromBase) return { config: parse(fromBase, `${CONFIG} on ${base.ref}`), from: `base ${base.commit.slice(0, 7)}` };
  const local = readIf(cwd, CONFIG);
  if (!local) throw bad("bad_config", `missing ${CONFIG}; run: node gate.mjs init`);
  return { config: parse(local, CONFIG), from: "this branch, because the base has none yet" };
}

const DEPS = ["node_modules", ".venv", "venv"];

/** A copy of `commit` with the same installed packages, so both sides run in equal setups. */
export async function withWorktree(cwd, commit, config, body) {
  const dir = mkdtempSync(join(tmpdir(), "entropy-base-"));
  git(cwd, ["worktree", "add", "--detach", "--quiet", dir, commit]);
  try {
    for (const dep of DEPS) if (has(cwd, dep) && !has(dir, dep)) symlinkSync(join(cwd, dep), join(dir, dep));
    if (config?.setup) {
      const ran = await runArgv(config.setup, { cwd: dir, timeoutMs: 600_000 });
      if (ran.code !== 0) throw bad("base_not_measured", `setup failed on the base: ${ran.stderr.trim().split("\n").pop()}`);
    }
    return await body(dir);
  } finally {
    // Drop the links first, so nothing below can reach the real packages through them.
    for (const dep of DEPS) if (lstatSync(join(dir, dep), { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(join(dir, dep));
    tryGit(cwd, ["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    tryGit(cwd, ["worktree", "prune"]);
  }
}

// ------------------------------------------------------------------ comparison

/** Names in `head` beyond how often they already occur in `base`. */
export function beyond(head, base) {
  const left = new Map();
  for (const name of base) left.set(name, (left.get(name) || 0) + 1);
  return head.filter((name) => {
    const n = left.get(name) || 0;
    if (n) left.set(name, n - 1);
    return n === 0;
  });
}

const FIX = /^(?:bug)?fix(?:\([^)]*\))?!?:/i;

async function compareWithBase({ cwd, base, config, head, change, commits, out }) {
  const need = head.filter((r) => r.status === "FAIL" || r.status === "TIMEOUT" || (r.kind === "test" && r.total !== null));
  if (!need.length) return;
  const checkOf = (id) => config.checks.find((c) => c.id === id);
  const branch = tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) || "";
  const isFix = /(?:^|\/)(?:bug|hot)?fix[/-]/.test(branch) || commits.some((c) => FIX.test(c.subject));
  const tests = change.files.filter((f) => f.status !== "D" && isTestFile(f.path)).map((f) => f.path);
  if (isFix && !tests.length) out.warnings.push({ code: "fix-without-test", message: "this change is named a fix but changes no test" });

  await withWorktree(cwd, base.commit, config, async (dir) => {
    const before = new Map();
    for (const r of need) before.set(r.id, await runCheck(checkOf(r.id), config, dir));
    for (const r of need) {
      const b = before.get(r.id);
      const measured = !b.setupFault && b.status !== "ERROR" && b.status !== "TIMEOUT";
      r.base = { status: measured ? b.status : "NOT_MEASURED", total: b.total, skipped: b.skipped };
      if (!measured && r.status !== "TIMEOUT") out.warnings.push({ code: "base-not-measured", message: `${r.id} could not run on the base (${b.reason}), so every failure counts as new and test counts were not compared` });
      if (r.status === "TIMEOUT") {
        if (b.status === "PASS") Object.assign(r, { status: "FAIL", reason: "timeout_fail", names: [`${r.id} finished on the base and now times out`] });
      } else if (r.status === "FAIL" && measured && b.status === "FAIL") {
        if (!r.names || !b.names) Object.assign(r, { status: "CANNOT_COMPARE", reason: "cannot_compare" });
        else {
          const fresh = beyond(r.names, b.names);
          out.known.push(...beyond(r.names, fresh).map((name) => ({ check: r.id, name })));
          if (fresh.length) r.names = fresh;
          else Object.assign(r, { status: "KNOWN_FAIL", reason: "failed_before", names: [] });
        }
      }
      if (r.kind === "test" && measured && r.total !== null && b.total !== null && r.total - r.skipped < b.total - b.skipped) {
        const note = commits.map((c) => /^Tests-Removed:\s*(\S.{4,})$/im.exec(c.body)?.[1]).find(Boolean);
        const message = `${r.id} ran ${r.total - r.skipped} tests, the base ran ${b.total - b.skipped}`;
        if (note) out.warnings.push({ code: "tests-dropped", message: `${message}; reason given: ${note}` });
        else out.findings.push({ check: r.id, rule: "tests-dropped", path: "", message, fix: "Restore the tests, or add a commit line `Tests-Removed: <reason>`." });
      }
    }
    if (!isFix || !tests.length) return;
    for (const path of tests) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      copyFileSync(join(cwd, path), join(dir, path));
    }
    let shown = false;
    let unclear = false;
    for (const r of need.filter((n) => n.kind === "test")) {
      const after = await runCheck(checkOf(r.id), config, dir);
      if (after.setupFault || after.status === "ERROR" || after.status === "TIMEOUT") unclear = true;
      else if (after.status === "FAIL" && (!after.names || beyond(after.names, before.get(r.id).names || []).length)) shown = true;
    }
    if (shown) return;
    if (unclear) out.warnings.push({ code: "fix-proof-unclear", message: "the changed tests could not run on the old code, so nothing shows they catch the fault" });
    else out.findings.push({ check: "fix-proof", rule: "vacuous-fix", path: tests[0], message: "the changed tests also pass on the code before the fix", fix: "Write the test so that it fails without the fix." });
  });
}

function sizeAndWiringWarnings(cwd, change) {
  const warnings = [];
  for (const { path, status } of change.files) {
    const abs = join(cwd, path);
    if (status === "D" || !isSource(path) || !existsSync(abs) || !statSync(abs).isFile()) continue;
    if (/(?:^|\/)(?:fixtures|generated|__generated__|vendor|node_modules)\/|\.generated\.|\.pb\.go$/.test(path)) continue;
    const text = readFileSync(abs, "utf8");
    const lines = text.split("\n").length;
    if (lines > MAX_LINES && !/@generated|Code generated|AUTO-GENERATED/i.test(text.slice(0, 400))) {
      warnings.push({ code: "max-lines", path, message: `hand-written source has ${lines} lines` });
    }
  }
  const touched = change.files.map((f) => f.path).filter((p) => p.startsWith(".entropy/gate") || p.startsWith(".entropy/ru") || p.startsWith(".github/workflows/"));
  if (touched.length) warnings.push({ code: "gate-changed", message: `a person must accept changes to the checks themselves: ${touched.join(", ")}` });
  const flows = join(cwd, ".github/workflows");
  const places = [".gitlab-ci.yml", ".pre-commit-config.yaml", "lefthook.yml", ".husky/pre-commit", ".husky/pre-push", "Makefile", "justfile", "package.json", ".claude/settings.json"];
  if (existsSync(flows)) places.push(...readdirSync(flows).map((n) => `.github/workflows/${n}`));
  if (!places.some((p) => /gate\.mjs/.test(readIf(cwd, p)))) warnings.push({ code: "unwired", message: "no CI file or hook runs gate.mjs, so nothing runs it without being asked" });
  return warnings;
}

// --------------------------------------------------------------------- verdict

export async function runGate({ cwd, base: named, advise = false }) {
  const report = { verdict: "ERROR", reason: "", exit_code: EXIT.ERROR, head: null, base: null, base_ref: null, tree: null, dirty: null, rules_from: null, started_at: new Date().toISOString(), node: process.version, checks: [], findings: [], known_failures: [], warnings: [], diff: { files: 0, lines: 0 } };
  const finish = (verdict, reason, message) => Object.assign(report, { verdict, reason, exit_code: EXIT[verdict], ...(message ? { message } : {}) });
  try {
    const base = resolveBase(cwd, named);
    const { config, from } = readRules(cwd, base);
    const change = readChange(cwd, base.commit);
    const tree = treeId(cwd, change.untracked);
    const commits = git(cwd, ["log", "--no-merges", "--format=%s%x1f%b%x1e", `${base.commit}..HEAD`]).split("\x1e").map((c) => c.trim()).filter(Boolean).map((c) => ({ subject: c.split("\x1f")[0], body: c.split("\x1f")[1] || "" }));
    Object.assign(report, {
      head: git(cwd, ["rev-parse", "HEAD"]).trim(), base: base.commit, base_ref: base.ref, tree, rules_from: from,
      dirty: git(cwd, ["status", "--porcelain", "--", ":/", ...LEDGERS.map((l) => `:(exclude,top)${l}`)]).trim() !== "",
      diff: { files: change.files.length, lines: change.added.length },
    });
    if (config.retired.length) report.warnings.push({ code: "retired-setting", message: `delete these unused settings from gate.json: ${config.retired.join(", ")}` });

    const rules = [...RULES, ...config.repoRules];
    const now = scanLines(change.added, { rules, knownSafe: config.known_safe });
    const seen = new Set(now.findings.map((f) => f.safe_id));
    const past = scanLines(change.history, { rules: RULES.filter((r) => r.kind === "secret"), knownSafe: config.known_safe }).findings.filter((f) => !seen.has(f.safe_id) && seen.add(f.safe_id));
    report.findings.push(...now.findings, ...past);
    report.warnings.push(...now.warnings, ...sizeAndWiringWarnings(cwd, change));

    const head = [];
    for (const check of config.checks) head.push(await runCheck(check, config, cwd));
    if (treeId(cwd, change.untracked) !== tree) {
      finish("ERROR", "tree_changed", "files changed while the checks ran, so this result covers no single version");
      return report;
    }
    if (change.files.length) {
      const out = { findings: report.findings, warnings: report.warnings, known: report.known_failures };
      await compareWithBase({ cwd, base, config, head, change, commits, out });
    }
    for (const r of head) {
      if (r.status !== "FAIL") continue;
      for (const name of r.names?.length ? r.names : [r.tail.split("\n").pop() || "failed"]) {
        report.findings.push({ check: r.id, rule: r.reason, path: "", message: name, fix: `Run: ${r.argv.join(" ")}` });
      }
    }
    report.checks = head.map(({ names, setupFault, ...rest }) => rest);

    const stuck = head.find((r) => r.status === "ERROR" || r.status === "TIMEOUT");
    if (stuck) finish("ERROR", stuck.reason, `${stuck.id}: ${stuck.tail}`);
    else if (report.findings.length) finish("FAIL", report.findings[0].rule);
    else if (head.some((r) => r.status === "CANNOT_COMPARE")) finish("BASE_RED", "cannot_compare", "a check fails on both sides and prints no names, so a new failure cannot be told from an old one");
    else finish("PASS", report.known_failures.length ? "known_failures" : "ok");

    if (advise) {
      if (!config.advisor) report.advice = "no advisor is set in gate.json";
      else {
        const ran = await runArgv(config.advisor, { cwd, input: JSON.stringify(report), timeoutMs: 600_000 });
        report.advice = ran.code === 0 ? ran.stdout.trim() : `the advisor failed: ${ran.stderr.trim()}`;
      }
    }
    writeFileSync(lastRunPath(cwd), JSON.stringify(report));
  } catch (err) {
    finish("ERROR", err.code && /^[a-z_]+$/.test(err.code) ? err.code : "gate_broke", err.message);
  }
  return report;
}

/** Kept inside .git, so it is never committed and never changes the tree it describes. */
export const lastRunPath = (cwd) => resolve(cwd, git(cwd, ["rev-parse", "--git-path", "entropy-last-run.json"]).trim());

export const summaryLine = (r) =>
  `gate: ${r.verdict} (${r.reason}) head=${(r.head || "none").slice(0, 12)} base=${r.base_ref || "none"}@${(r.base || "none").slice(0, 7)} tree=${(r.tree || "none").slice(0, 12)}${r.dirty ? " dirty" : ""}`;

function printReport(r) {
  for (const c of r.checks) {
    const count = c.total === null ? "count unknown" : `${c.total - c.skipped} ran${c.estimated ? " (estimated from files)" : ""}, ${c.skipped} skipped`;
    const was = c.base && c.base.total !== null && c.base.status !== "NOT_MEASURED" ? `, base ran ${c.base.total - c.base.skipped}` : "";
    console.log(`  ${c.status.padEnd(10)} ${c.id}: ${count}${was}`);
  }
  console.log(`  scanned ${r.diff.lines} added lines in ${r.diff.files} files; rules from ${r.rules_from}`);
  for (const f of r.findings) console.log(`  FINDING ${f.path ? `${f.path}${f.line ? `:${f.line}` : ""} ` : ""}[${f.rule}] ${f.message}\n          fix: ${f.fix}${f.safe_id ? ` If it is known to be harmless, add "${f.safe_id}" to known_safe.` : ""}`);
  if (r.known_failures.length) console.log(`  ${r.known_failures.length} known failure(s), already on the base:\n${r.known_failures.map((k) => `          ${k.check}: ${k.name}`).join("\n")}`);
  for (const w of r.warnings) console.log(`  WARN [${w.code}] ${w.path ? `${w.path}: ` : ""}${w.message}`);
  if (r.message) console.log(`  ${r.message}`);
  if (r.advice) console.log(`  ADVICE (a model's opinion; it cannot change the result)\n${r.advice}`);
  console.log(summaryLine(r));
}

export function initGate({ cwd, force }) {
  const dir = join(cwd, ".entropy");
  const dest = join(dir, "gate.json");
  if (existsSync(dest) && !force) throw bad("exists", "gate.json already exists; pass --force to overwrite");
  const config = discover(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(dest, `${JSON.stringify(config, null, 2)}\n`);
  for (const name of ["gate.mjs", "rules.mjs", "review.mjs"]) if (resolve(HERE) !== resolve(dir)) copyFileSync(join(HERE, name), join(dir, name));
  return config;
}

export function parseArgs(argv) {
  const out = { cmd: null, cwd: process.cwd(), base: undefined, json: false, force: false, advise: false, start: false };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith("-")) out.cmd = rest.shift();
  const flags = new Set(["json", "force", "advise", "start", "help"]);
  const values = new Set(["cwd", "base", "bar", "owner", "record", "body"]);
  while (rest.length) {
    const name = rest.shift();
    const key = name.replace(/^--/, "");
    if (name === "-h") out.help = true;
    else if (name.startsWith("--") && flags.has(key)) out[key] = true;
    else if (name.startsWith("--") && values.has(key) && rest.length) out[key] = rest.shift();
    else throw bad("bad_arguments", `unknown or incomplete argument: ${name}`);
  }
  out.cwd = resolve(out.cwd);
  return out;
}

const HELP = readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].split("\n").slice(2).map((l) => l.replace(/^ \* ?/, "")).join("\n");

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || !args.cmd) {
    console.log(HELP);
    return args.help ? 0 : EXIT.ERROR;
  }
  if (args.cmd === "init") {
    const config = initGate(args);
    if (args.json) console.log(JSON.stringify(config, null, 2));
    else console.log(`wrote ${CONFIG} with ${config.checks.length} check(s): ${config.checks.map((c) => c.argv.join(" ")).join("; ") || "none found, add one"}\nNext: commit .entropy/, then run "node .entropy/gate.mjs run" from CI and a pre-push hook.`);
    return config.checks.length ? 0 : EXIT.ERROR;
  }
  if (args.cmd === "run") {
    const report = await runGate(args);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
    return report.exit_code;
  }
  if (args.cmd === "review") return reviewMain(args);
  throw bad("bad_arguments", `unknown command: ${args.cmd}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`gate: ERROR (${err.code || "gate_broke"}) ${err.message}`);
      process.exitCode = EXIT.ERROR;
    },
  );
}
