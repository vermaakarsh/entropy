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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RULES, cleanEnv, compileRepoRules, git, isMain, isSource, isTestFile, readChange, scanLines } from "./rules.mjs";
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
const PARSERS = new Set(["node-test", "node-test-tap", "node-test-loose", "pytest", "unittest", "go-test-json", "cargo-test", "gofmt", "clippy-json", "file-count", "exit-code"]);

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

const live = { copies: new Set(), children: new Set() };
const killGroup = (pid, signal) => {
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
};

/** An interrupted run must not leave a measurement running or a copy behind. */
function armSignals() {
  if (live.armed) return;
  live.armed = true;
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.on(signal, () => {
      for (const pid of live.children) killGroup(pid, "SIGKILL");
      for (const dir of live.copies) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      process.exit(code);
    });
  }
}

export function runArgv(argv, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, input, env } = {}) {
  armSignals();
  return new Promise((done) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: cleanEnv(env), detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const out = { code: 1, stdout: "", stderr: "", timedOut: false, missing: false };
    if (child.pid) live.children.add(child.pid);
    const ended = (result) => {
      clearTimeout(timer);
      live.children.delete(child.pid);
      done(result);
    };
    const timer = setTimeout(() => {
      out.timedOut = true;
      killGroup(child.pid, "SIGTERM");
      setTimeout(() => killGroup(child.pid, "SIGKILL"), 400).unref();
    }, timeoutMs);
    child.stdout.on("data", (d) => (out.stdout += d));
    child.stderr.on("data", (d) => (out.stderr += d));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("error", (err) => ended({ ...out, code: 127, missing: err.code === "ENOENT", stderr: `${out.stderr}${err.message}` }));
    child.on("close", (code) => ended({ ...out, code: code ?? 1, missing: code === 127 }));
  });
}

function countFiles(root, extension) {
  const names = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0");
  return names.filter((n) => (extension === "ts" ? /\.tsx?$/ : new RegExp(`\\.${extension}$`)).test(n)).length;
}

const sum = (text, re) => [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);
const first = (text, re) => Number(re.exec(text)?.[1] || 0);

/** Totals and failures from the common JavaScript runners: node, jest, vitest, mocha. */
function parseNode(text) {
  const names = [];
  const lines = text.split("\n");
  const place = (l) => l?.replace(/^\s*location: '(?:file:\/\/)?|:\d+:\d+'?\s*$/g, "");
  let total = sum(text, /^(?:#|ℹ) tests (\d+)/gm);
  if (total) {
    const stack = [];
    const summary = lines.findIndex((l) => /^✖ failing tests:/.test(l));
    lines.forEach((line, i) => {
      const sub = /^( *)# Subtest: (.+)$/.exec(line);
      if (sub) stack.splice(sub[1].length / 4, stack.length, sub[2]);
      const tap = /^( *)not ok \d+ - (.+?)(?: # .*)?$/.exec(line);
      if (tap) {
        const where = lines.slice(i + 1, i + 8).find((l) => /^\s*location: '/.test(l));
        names.push(`${where ? `${place(where)}: ` : ""}${[...stack.slice(0, tap[1].length / 4), tap[2]].join(" > ")}`);
      }
      const spec = /^\s*✖ (.+?)(?: \([\d.]+ms\))?$/.exec(line);
      if (!spec || i === summary) return;
      // The closing summary names each file, so where there is one, only that part counts.
      if (summary < 0) names.push(spec[1]);
      else if (i > summary) names.push(`${/^test at (.+):\d+:\d+$/.exec(lines[i - 1])?.[1] ?? "?"}: ${spec[1]}`);
    });
    return { total, skipped: sum(text, /^(?:#|ℹ) skipped (\d+)/gm) + sum(text, /^(?:#|ℹ) todo (\d+)/gm), failed: sum(text, /^(?:#|ℹ) fail (\d+)/gm), names };
  }
  const jest = [...text.matchAll(/^\s*Tests:\s+(.+)$/gm)].map((m) => m[1]).join(" ");
  const vitest = [...text.matchAll(/^\s*Tests\s+(.+\(\d+\))$/gm)].map((m) => m[1]).join(" ");
  const counts = jest || vitest || text;
  const word = (re) => sum(counts, re);
  total = jest ? word(/(\d+) total/g) : vitest ? word(/\((\d+)\)/g) : word(/^\s*(\d+) (?:passing|failing|pending)\b/gm);
  for (const line of lines) {
    const m = /^\s*● (.+ › .+)$/.exec(line) || /^\s*FAIL\s+(.+ > .+)$/.exec(line);
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return { total, skipped: jest || vitest ? word(/(\d+) (?:skipped|todo)/g) : word(/^\s*(\d+) pending\b/gm), failed: jest || vitest ? word(/(\d+) failed/g) : word(/^\s*(\d+) failing\b/gm), names };
}

/** How much ran, how much was skipped, and the exact name of each failure (null: they cannot be told apart). */
export function parseOutput(check, ran, root) {
  // Each side runs in its own folder, so that folder's name must not make a failure look new.
  const strip = (t) => [root, existsSync(root) ? realpathSync(root) : root].reduce((all, dir) => all.replaceAll(`${dir}/`, ""), t.replace(/\u001b\[[0-9;]*m/g, ""));
  const text = strip(`${ran.stdout}\n${ran.stderr}`);
  const listed = (names, failed = 0) => (names.length && names.length >= failed ? names : null);
  const located = () => {
    const names = [];
    for (const line of text.split("\n")) {
      const m = /^\s*(?:Diff in )?([\w@./\\-]+\.\w+)[:(]\d+(?:[:,]\d+)?\)?:?\s*(.*)$/.exec(line);
      if (m) names.push(`${m[1]}: ${m[2]}`.trim());
      // An error with no file is still an error. Numbers in it are mostly counts of the rest.
      else if (/\b(?:error|fatal|failed|exception)\b/i.test(line)) names.push(line.trim().replace(/\d+/g, "#"));
    }
    return listed(names);
  };
  switch (check.parser) {
    case "node-test":
    case "node-test-tap":
    case "node-test-loose": {
      const { total, skipped, failed, names } = parseNode(text);
      return { total, skipped, names: listed(names, failed) };
    }
    case "pytest": {
      const skipped = first(text, /(\d+) skipped/);
      const total = first(text, /(\d+) passed/) + first(text, /(\d+) failed/) + first(text, /(\d+) errors?\b/) + skipped;
      const names = [...text.matchAll(/^(?:FAILED|ERROR) (.+?)(?: - .*)?$/gm)].map((m) => m[1]);
      return { total, skipped, names: listed(names, first(text, /(\d+) failed/) + first(text, /(\d+) errors?\b/)) };
    }
    case "unittest": {
      const names = [...text.matchAll(/^(?:FAIL|ERROR): (.+)$/gm)].map((m) => m[1]);
      return { total: first(text, /Ran (\d+) tests?/), skipped: first(text, /skipped=(\d+)/), names: listed(names) };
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
      return { total: seen.pass + seen.fail + seen.skip, skipped: seen.skip, names: listed(names) };
    }
    case "cargo-test": {
      const names = [];
      let crate = "";
      // Cargo prints which binary it runs on stderr, so put the two streams side by side where we can.
      for (const line of text.split("\n")) {
        crate = /^\s*Running .*\/([\w-]+)-[0-9a-f]+\)/.exec(line)?.[1] ?? /^\s*Doc-tests (\S+)/.exec(line)?.[1] ?? crate;
        const failed = /^test (.+?) \.\.\. FAILED$/.exec(line);
        if (failed) names.push(crate ? `${crate}: ${failed[1]}` : failed[1]);
      }
      return { total: sum(text, /^running (\d+) tests?/gm), skipped: sum(text, /(\d+) ignored;/g), names: listed(names, sum(text, /(\d+) failed;/g)) };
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

async function runCheck(check, config, cwd, env) {
  const started = Date.now();
  const ran = await runArgv(check.argv, { cwd, env, timeoutMs: check.timeout_ms || config.timeouts?.default_ms });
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
  // Comparing HEAD with itself looks at nothing, so do it only when there is nothing else to compare with.
  const others = git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]).split("\n").filter(Boolean);
  if (others.length > 1) throw bad("base_unreadable", "cannot tell which branch this one will merge into; name it with --base <branch>");
  return { ref: "HEAD", commit: git(cwd, ["rev-parse", "HEAD"]).trim() };
}

/** Commands always run from the top of the repository, wherever the user stands. */
export const topOf = (cwd) => tryGit(cwd, ["rev-parse", "--show-toplevel"]) || cwd;

/** Content hash of tracked files plus the given untracked ones; ledgers are left out. */
export function treeId(cwd, untracked) {
  const extra = untracked ?? git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), "entropy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    // Start from the real index, so that a file only staged or marked with `add -N` counts too.
    const index = resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]).trim());
    if (existsSync(index)) {
      copyFileSync(index, env.GIT_INDEX_FILE);
      // Git trusts a file's timestamp only if the index is newer. A copy is, so give it the old time back.
      const { atime, mtime } = statSync(index);
      utimesSync(env.GIT_INDEX_FILE, atime, new Date(Math.floor(mtime.getTime()) - 1));
    } else git(cwd, ["read-tree", "HEAD"], env);
    git(cwd, ["add", "-u", "--", ":/"], env);
    const present = extra.filter((p) => existsSync(join(cwd, p)));
    if (present.length) git(cwd, ["add", "--", ...present], env);
    git(cwd, ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...LEDGERS], env);
    return git(cwd, ["write-tree"], env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The base's rules decide. Rules this branch adds run as well, so a new rule is tried
 * where it is written, and an invalid gate.json is caught before it lands on everyone.
 */
function readRules(cwd, base, warnings) {
  const parse = (text, where) => {
    try {
      return validateConfig(JSON.parse(text));
    } catch (err) {
      throw bad(/^[a-z_]+$/.test(err.code || "") ? err.code : "bad_config", `${where}: ${err.message}`);
    }
  };
  const text = readIf(cwd, CONFIG);
  const mine = text ? parse(text, `${CONFIG} on this branch`) : null;
  const theirs = tryGit(cwd, ["show", `${base.commit}:${CONFIG}`]);
  if (!theirs) {
    if (!mine) throw bad("bad_config", `missing ${CONFIG}; run: node gate.mjs init`);
    return { config: { ...mine, claimedSafe: [] }, from: "this branch, because the base has none yet" };
  }
  let config;
  try {
    config = parse(theirs, `${CONFIG} on ${base.ref}`);
  } catch (err) {
    if (!mine || theirs === text.trim()) throw err;
    warnings.push({ code: "base-gate-broken", message: `a person must accept this repair, judged by its own rules: ${err.message}` });
    return { config: { ...mine, claimedSafe: [] }, from: "this branch, because the base's gate.json is broken" };
  }
  const known = new Set(config.repoRules.map((r) => JSON.stringify([r.id, r.files.source, r.re.source])));
  const added = (mine?.repoRules || []).filter((r) => !known.has(JSON.stringify([r.id, r.files.source, r.re.source])));
  const claimedSafe = (mine?.known_safe || []).filter((id) => !(config.known_safe || []).includes(id));
  return { config: { ...config, claimedSafe, repoRules: [...config.repoRules, ...added] }, from: `base ${base.commit.slice(0, 7)}${added.length ? `, plus ${added.length} new here` : ""}` };
}

const within = (dir, path) => path === dir || path.startsWith(`${dir}/`);

/**
 * Give a copy the installed packages without giving it the folder that holds them.
 * A package that is really part of this repository points at the copy's own version.
 */
function linkPackages(top, dir) {
  const source = join(top, "node_modules");
  if (existsSync(source) && !has(dir, "node_modules")) {
    const link = (name) => {
      const from = join(source, name);
      if (!existsSync(from)) return;
      const real = realpathSync(from);
      const ours = within(top, real) && !within(realpathSync(source), real);
      symlinkSync(ours ? join(dir, relative(top, real)) : from, join(dir, "node_modules", name));
    };
    mkdirSync(join(dir, "node_modules"));
    for (const name of readdirSync(source).filter((n) => n !== ".cache")) {
      if (!name.startsWith("@")) link(name);
      else {
        mkdirSync(join(dir, "node_modules", name));
        for (const scoped of readdirSync(join(source, name))) link(join(name, scoped));
      }
    }
  }
  for (const env of [".venv", "venv"]) if (has(top, env) && !has(dir, env)) symlinkSync(join(top, env), join(dir, env));
}

/**
 * Run `body` in a private copy of `commit`. The copy only reads the user's object store:
 * it is no worktree, so nothing here can touch their index, branches or worktree list.
 */
export async function withCopy(top, commit, setup, body) {
  armSignals();
  const root = realpathSync(top);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "entropy-copy-")));
  live.copies.add(dir);
  try {
    git(dir, ["init", "-q", "--template=", `--object-format=${git(root, ["rev-parse", "--show-object-format"]).trim()}`]);
    mkdirSync(join(dir, ".git/objects/info"), { recursive: true });
    writeFileSync(join(dir, ".git/objects/info/alternates"), `${resolve(root, git(root, ["rev-parse", "--git-path", "objects"]).trim())}\n`);
    const shallow = resolve(root, git(root, ["rev-parse", "--git-path", "shallow"]).trim());
    if (existsSync(shallow)) copyFileSync(shallow, join(dir, ".git/shallow"));
    for (const line of (tryGit(root, ["config", "--local", "--get-regexp", "^(core\\.(autocrlf|eol|symlinks|ignorecase)|filter\\.|user\\.)"]) || "").split("\n").filter(Boolean)) {
      git(dir, ["config", line.split(" ")[0], line.split(" ").slice(1).join(" ")]);
    }
    git(dir, ["update-ref", "--no-deref", "HEAD", commit]);
    git(dir, ["reset", "-q", "--hard"]);
    // An editable Python install points at the user's checkout; the copy's own source must win.
    const python = has(dir, "pyproject.toml", "setup.py", "setup.cfg") ? { PYTHONPATH: [join(dir, "src"), dir, process.env.PYTHONPATH].filter(Boolean).join(":") } : {};
    // With setup, the copy installs its own packages. A link here would let it empty the user's.
    if (!setup) linkPackages(root, dir);
    else {
      const ran = await runArgv(setup, { cwd: dir, env: python, timeoutMs: 600_000 });
      if (ran.code !== 0) throw bad("base_not_measured", `setup failed in a clean copy: ${errorLine(ran)}`);
    }
    return await body(dir, python);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    live.copies.delete(dir);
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

const FIX = /^(?:bug|hot)?fix(?:\([^)]*\))?!?:/i;
const MAX_FIXES = 5;

/**
 * Each fix must bring a test that fails on the code just before it. The commit's own
 * parent is used, so a fault made and fixed on one branch is judged fairly.
 */
async function proveFixes({ cwd, base, config, change, commits, out }) {
  const branch = tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) || "";
  const pick = (files) => ({ code: files.some((f) => isSource(f) && !isTestFile(f)), tests: files.filter((f) => isTestFile(f)) });
  let fixes = commits.filter((c) => FIX.test(c.subject)).map((c) => ({ name: c.subject, before: `${c.id}^`, after: c.id, ...pick(git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "--diff-filter=d", "-r", "-z", c.id]).split("\0").filter(Boolean)) }));
  if (!fixes.length && /(?:^|\/)(?:bug|hot)?fix[/-]/.test(branch)) fixes = [{ name: branch, before: base.commit, after: null, ...pick(change.files.filter((f) => f.status !== "D").map((f) => f.path)) }];
  fixes = fixes.filter((f) => f.code);
  if (fixes.length > MAX_FIXES) out.warnings.push({ code: "fix-proof-unclear", message: `only the latest ${MAX_FIXES} of ${fixes.length} fixes were tried on the old code` });
  for (const fix of fixes.slice(0, MAX_FIXES)) {
    if (!fix.tests.length) {
      out.warnings.push({ code: "fix-without-test", message: `"${fix.name}" changes code but no test, so nothing shows the fault or keeps it away` });
      continue;
    }
    await withCopy(cwd, git(cwd, ["rev-parse", fix.before]).trim(), config.setup, async (dir, env) => {
      const checks = config.checks.filter((c) => c.kind === "test");
      const old = new Map();
      for (const c of checks) old.set(c.id, await runCheck(c, config, dir, env));
      for (const path of fix.tests) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        if (fix.after) writeFileSync(join(dir, path), git(cwd, ["show", `${fix.after}:${path}`]));
        else copyFileSync(join(cwd, path), join(dir, path));
      }
      let unclear = !checks.length;
      for (const c of checks) {
        const now = await runCheck(c, config, dir, env);
        if (now.setupFault || now.status === "ERROR" || now.status === "TIMEOUT") unclear = true;
        else if (now.status === "FAIL" && (!now.names || beyond(now.names, old.get(c.id).names || []).length)) return;
      }
      if (unclear) out.warnings.push({ code: "fix-proof-unclear", message: `the tests of "${fix.name}" could not run on the old code, so nothing shows they catch the fault` });
      else out.findings.push({ check: "fix-proof", rule: "vacuous-fix", path: fix.tests[0], message: `the tests of "${fix.name}" also pass on the code before it`, fix: "Write the test so that it fails without the fix." });
    });
  }
}

async function compareWithBase({ cwd, base, config, head, commits, out }) {
  const need = head.filter((r) => r.status === "FAIL" || r.status === "TIMEOUT" || (r.kind === "test" && r.total !== null));
  if (!need.length) return;
  const checkOf = (id) => config.checks.find((c) => c.id === id);
  await withCopy(cwd, base.commit, config.setup, async (dir, env) => {
    const before = new Map();
    for (const r of need) before.set(r.id, await runCheck(checkOf(r.id), config, dir, env));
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
  const hooks = resolve(cwd, tryGit(cwd, ["rev-parse", "--git-path", "hooks"]) || ".git/hooks");
  const local = ["pre-commit", "pre-push"].map((n) => join(hooks, n)).filter((f) => existsSync(f)).map((f) => readFileSync(f, "utf8"));
  if (![...local, ...places.map((p) => readIf(cwd, p))].some((t) => /gate\.mjs/.test(t))) warnings.push({ code: "unwired", message: "no CI file or hook runs gate.mjs, so nothing runs it without being asked" });
  return warnings;
}

// --------------------------------------------------------------------- verdict

export async function runGate({ cwd: from, base: named, advise = false }) {
  const cwd = topOf(from);
  const report = { verdict: "ERROR", reason: "", exit_code: EXIT.ERROR, head: null, base: null, base_ref: null, tree: null, dirty: null, rules_from: null, started_at: new Date().toISOString(), node: process.version, checks: [], findings: [], known_failures: [], warnings: [], diff: { files: 0, lines: 0 } };
  const finish = (verdict, reason, message) => Object.assign(report, { verdict, reason, exit_code: EXIT[verdict], ...(message ? { message } : {}) });
  try {
    const base = resolveBase(cwd, named);
    const { config, from: source } = readRules(cwd, base, report.warnings);
    const change = readChange(cwd, base.commit);
    const tree = treeId(cwd, change.untracked);
    const commits = git(cwd, ["log", "--no-merges", "--format=%H%x1f%s%x1f%b%x1e", `${base.commit}..HEAD`]).split("\x1e").map((c) => c.trim()).filter(Boolean).map((c) => c.split("\x1f")).map(([id, subject, body = ""]) => ({ id, subject, body }));
    Object.assign(report, {
      head: git(cwd, ["rev-parse", "HEAD"]).trim(), base: base.commit, base_ref: base.ref, tree, rules_from: source,
      dirty: git(cwd, ["status", "--porcelain", "--", ":/", ...LEDGERS.map((l) => `:(exclude,top)${l}`)]).trim() !== "",
      diff: { files: change.files.length, lines: change.added.length },
    });
    if (config.retired.length) report.warnings.push({ code: "retired-setting", message: `delete these unused settings from gate.json: ${config.retired.join(", ")}` });

    const secrets = RULES.filter((r) => r.kind === "secret");
    const style = [...RULES.filter((r) => r.kind !== "secret"), ...config.repoRules];
    const now = scanLines(change.added, { rules: secrets, knownSafe: config.known_safe });
    const written = scanLines(change.fresh, { rules: style });
    const seen = new Set(now.findings.map((f) => f.safe_id));
    const past = scanLines(change.history, { rules: secrets, knownSafe: config.known_safe }).findings.filter((f) => !seen.has(f.safe_id) && seen.add(f.safe_id));
    // A value this branch itself calls safe is let through in plain sight, for a person to agree to.
    const claimed = (f) => config.claimedSafe.includes(f.safe_id);
    for (const f of [...now.findings, ...past].filter(claimed)) report.warnings.push({ code: "known-safe-added", path: f.path, line: f.line, message: `this branch says ${f.safe_id} (${f.rule}) is harmless; a person must agree` });
    report.findings.push(...[...now.findings, ...past].filter((f) => !claimed(f)), ...written.findings);
    report.warnings.push(...written.warnings, ...sizeAndWiringWarnings(cwd, change));

    const head = [];
    for (const check of config.checks) head.push(await runCheck(check, config, cwd));
    if (treeId(cwd, change.untracked) !== tree) {
      finish("ERROR", "tree_changed", "files changed while the checks ran, so this result covers no single version");
      return report;
    }
    if (change.files.length) {
      const out = { findings: report.findings, warnings: report.warnings, known: report.known_failures };
      await compareWithBase({ cwd, base, config, head, commits, out });
      await proveFixes({ cwd, base, config, change, commits, out });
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
        report.advice = ran.code === 0 ? ran.stdout.trim() : `the advisor failed: ${errorLine(ran)}`;
      }
    }
    writeFileSync(lastRunPath(cwd), JSON.stringify(report));
  } catch (err) {
    finish("ERROR", err.code && /^[a-z_]+$/.test(err.code) ? err.code : "gate_broke", err.message);
  }
  return report;
}

/** The line of a failed command's output that says what went wrong. */
export function errorLine(ran) {
  const lines = `${ran.stderr}\n${ran.stdout}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /error|exception|not found|no such/i.test(l) && !/^at /.test(l)) || lines.at(-1) || `exit ${ran.code}`;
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

export function initGate({ cwd: from, force }) {
  const cwd = topOf(from);
  const dir = join(cwd, ".entropy");
  const dest = join(dir, "gate.json");
  if (existsSync(dest) && !force) throw bad("exists", "gate.json already exists; pass --force to overwrite");
  const config = discover(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(dest, `${JSON.stringify(config, null, 2)}\n`);
  for (const name of ["gate.mjs", "rules.mjs", "review.mjs", "climb.mjs"]) if (resolve(HERE) !== resolve(dir)) copyFileSync(join(HERE, name), join(dir, name));
  // Both ledgers only ever grow, so two branches can always be merged by keeping every line.
  const attributes = readIf(cwd, ".gitattributes");
  const lines = LEDGERS.map((l) => `${l} merge=union`).filter((l) => !attributes.split("\n").includes(l));
  if (lines.length) writeFileSync(join(cwd, ".gitattributes"), `${attributes && !attributes.endsWith("\n") ? `${attributes}\n` : attributes}${lines.join("\n")}\n`);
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
    else console.log(`wrote ${CONFIG} with ${config.checks.length} check(s): ${config.checks.map((c) => c.argv.join(" ")).join("; ") || "none found, add one"}\nNext: read .entropy/gate.json, commit it with .gitattributes, then run the gate from CI and a pre-push hook.`);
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

if (isMain(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`gate: ERROR (${err.code || "gate_broke"}) ${err.message}`);
      process.exitCode = EXIT.ERROR;
    },
  );
}
