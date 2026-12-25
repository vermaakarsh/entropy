#!/usr/bin/env node
/**
 * Deterministic gate for one change. No dependencies, no model.
 *
 *   gate.mjs init   [--cwd <dir>] [--force]
 *   gate.mjs run    [--cwd <dir>] [--base <ref>] [--json] [--advise]
 *   gate.mjs review [--cwd <dir>] [--start | --record <file>] [--bar <text>] [--owner <words>] [--body <file>]
 *
 * Exit: 0 PASS | 1 FAIL | 2 ERROR, could not decide | 3 BASE_RED, the base fails as well
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env || cleanEnv(), detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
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

/** Totals from the common JavaScript runners: node, jest, vitest, mocha. */
function countNode(text) {
  const tests = sum(text, /^(?:#|ℹ) tests (\d+)/gm);
  if (tests) return { total: tests, skipped: sum(text, /^(?:#|ℹ) (?:skipped|todo) (\d+)/gm) };
  const jest = [...text.matchAll(/^\s*Tests:\s+(.+)$/gm)].map((m) => m[1]).join(" ");
  if (jest) return { total: sum(jest, /(\d+) total/g), skipped: sum(jest, /(\d+) (?:skipped|todo)/g) };
  const vitest = [...text.matchAll(/^\s*Tests\s+(.+\(\d+\))$/gm)].map((m) => m[1]).join(" ");
  if (vitest) return { total: sum(vitest, /\((\d+)\)/g), skipped: sum(vitest, /(\d+) (?:skipped|todo)/g) };
  return { total: sum(text, /^\s*(\d+) (?:passing|failing|pending)\b/gm), skipped: sum(text, /^\s*(\d+) pending\b/gm) };
}

/**
 * How much ran and how much was skipped. Which test failed is left to the person reading:
 * no parser here ever turns a red command into a pass.
 */
export function parseOutput(check, ran, root) {
  const text = `${ran.stdout}\n${ran.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
  const files = (extension) => ({ total: countFiles(root, extension), estimated: true, skipped: 0 });
  switch (check.parser) {
    case "node-test":
    case "node-test-tap":
    case "node-test-loose":
      return countNode(text);
    case "pytest": {
      const skipped = first(text, /(\d+) skipped/);
      return { total: first(text, /(\d+) passed/) + first(text, /(\d+) failed/) + first(text, /(\d+) errors?\b/) + skipped, skipped };
    }
    case "unittest":
      return { total: first(text, /Ran (\d+) tests?/), skipped: first(text, /skipped=(\d+)/) };
    case "go-test-json": {
      const seen = { pass: 0, fail: 0, skip: 0 };
      for (const line of ran.stdout.split("\n")) {
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line);
        if (event.Test && event.Action in seen) seen[event.Action]++;
      }
      return { total: seen.pass + seen.fail + seen.skip, skipped: seen.skip };
    }
    case "cargo-test":
      return { total: sum(text, /^running (\d+) tests?/gm), skipped: sum(text, /(\d+) ignored;/g) };
    case "gofmt":
      return { ...files("go"), failed: ran.stdout.trim() !== "" };
    case "clippy-json":
      return { ...files("rs"), failed: ran.stdout.split("\n").some((l) => l.includes('"reason":"compiler-message"') && l.includes('"spans":[{')) };
    case "file-count":
      return files(check.count_glob);
    default:
      return { total: null, skipped: 0 };
  }
}

// What a program says when something it needs is not there, rather than when a test fails.
const LACKS = /ENOENT|no such file or directory|no module named|command not found|no required module provides|(?:can(?:no|')t|could(?: not|n't)|unable to) (?:find|resolve|load|open|read) (?:the )?(?:module|package|crate|file|library)/i;

/** The first such line that only the copy in `dir` prints. One that the checkout prints as well says nothing about the copy. */
function onlyThere(copy, checkout, dir) {
  const lines = (text) => text.split("\n").filter((l) => LACKS.test(l)).map((l) => l.slice(0, 2000));
  // Folders, times and line numbers differ from run to run.
  const plain = (line) => line.replace(/\S*[\\/](?=[^\\/\s])/g, "").replace(/\d+/g, "").trim();
  const known = new Set(lines(checkout).map(plain));
  // A file missing outside the copy, such as a temporary one, is missing for both.
  const outside = (l) => /(?:ENOENT|no such file or directory).*?['"\s]\/[^\s/]+\//i.test(l) && !l.includes(dir);
  return lines(copy).find((l) => !outside(l) && !known.has(plain(l)))?.trim();
}

async function runCheck(check, config, cwd, env) {
  const started = Date.now();
  const ran = await runArgv(check.argv, { cwd, env, timeoutMs: check.timeout_ms || config.timeouts?.default_ms });
  const result = { id: check.id, kind: check.kind || "command", argv: check.argv, duration_ms: Date.now() - started, output: `${ran.stdout}\n${ran.stderr}` };
  const tail = () => result.output.trim().split("\n").slice(-6).join("\n");
  const none = { total: 0, skipped: 0 };
  if (ran.timedOut) return { ...result, ...none, status: "TIMEOUT", reason: "timeout", tail: tail() };
  if (ran.missing) return { ...result, ...none, status: "ERROR", reason: "tool_missing", tail: `${check.argv[0]} was not found` };
  const { failed, ...counts } = parseOutput(check, ran, cwd);
  if (ran.code !== 0 || failed) return { ...result, ...counts, status: "FAIL", reason: "check_failed", tail: tail() };
  if (counts.total !== null && counts.total - counts.skipped < (check.min_count ?? config.min_count)) return { ...result, ...counts, status: "ERROR", reason: "no_units", tail: tail() };
  return { ...result, ...counts, status: "PASS", reason: "ok", tail: "" };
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
 * Clone the installed packages into the copy. Nothing is shared: links between packages are
 * relative, so in the clone they lead to the copy's own code, and tools may write there.
 */
function clonePackages(root, dir, setup) {
  const ignored = git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).split("\0");
  for (const folder of ignored.filter((p) => /(?:^|\/)node_modules\/$/.test(p)).map((p) => p.slice(0, -1))) {
    if (!existsSync(dirname(join(dir, folder)))) continue;
    cpSync(join(root, folder), join(dir, folder), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    const names = readdirSync(join(dir, folder)).flatMap((n) => (/^@|^\.bin$/.test(n) ? readdirSync(join(dir, folder, n)).map((m) => join(n, m)) : [n]));
    const leak = names.find((n) => existsSync(join(dir, folder, n)) && within(root, realpathSync(join(dir, folder, n))));
    // Setup installs what is missing, so with it a folder that cannot be cloned is just left out.
    if (leak && setup) rmSync(join(dir, folder), { recursive: true, force: true });
    else if (leak) throw bad("base_not_measured", `${folder}/${leak} leads back into your checkout, so both sides would run the same code. Set "setup" to the command that installs packages`);
  }
}

// Settings of tools that install or build may name a place that other projects share, so a copy
// gets none of them, except those that say where to fetch from, how to sign in or where to cache.
const TOOL = /^(?:VIRTUAL_ENV$|PYTHONHOME$|(?:PIP|PIPENV|UV|PDM|HATCH|POETRY|CONDA|MAMBA|CARGO)_)/;
const FETCH = /INDEX|URL|PROXY|REGISTR|TOKEN|USERNAME|PASSWORD|AUTH|CERT|HTTP|NET_|LINKS|CACHE|OFFLINE|CONFIG_FILE|TIMEOUT|RETR|^CARGO_HOME|^UV_PYTHON=[\d.]+$/;

/** Does this text name the checkout? A neighbour such as app-tools beside app is not meant. */
const naming = (roots) => {
  const res = roots.map((r) => new RegExp(`${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`));
  return (text) => res.some((re) => re.test(text));
};

/**
 * The user's environment without anything that leads back to their checkout. Keys and settings
 * stay, since a measurement may need them.
 */
function copyEnv(roots, dir, setup) {
  const env = cleanEnv();
  // Without setup, an active Python environment is only read, so its tools may stay on PATH.
  const active = env.VIRTUAL_ENV && join(env.VIRTUAL_ENV, "bin");
  const names = naming(roots);
  const leads = (part) => names(part) || (part.startsWith("/") && existsSync(part) && names(realpathSync(part)));
  for (const [key, value] of Object.entries(env)) {
    const parts = value.split(":");
    const kept = parts.filter((p) => (p === active ? !setup : !leads(p)));
    if ((TOOL.test(key) && !FETCH.test(`${key}=${value}`)) || (kept.length < parts.length && !(/PATH$/.test(key) && kept.length))) delete env[key];
    else env[key] = kept.join(":");
  }
  const target = join(dir, "target");
  return { ...env, PWD: dir, PYTHONDONTWRITEBYTECODE: "1", CARGO_TARGET_DIR: target, CARGO_BUILD_TARGET_DIR: target, POETRY_VIRTUALENVS_IN_PROJECT: "true", PIPENV_VENV_IN_PROJECT: "1" };
}

/** Use this Python environment, as if it had been activated. */
const activate = (home, env) => ({ ...env, VIRTUAL_ENV: home, PATH: `${join(home, "bin")}:${env.PATH}` });

/**
 * Setup may install Python packages, wherever in the repository they are listed, so it always
 * gets an environment of its own to put them in. The user's `python3` makes it, for its version.
 * It lies in the folder above the copy, where pip finds it on PATH and uv by looking upwards, so
 * that a setup which makes its own `.venv` starts clean.
 */
async function ownPython(box, dir, env, setup) {
  const home = join(box, ".venv");
  const made = await runArgv(["python3", "-m", "venv", home], { cwd: box, timeoutMs: 600_000 });
  if (made.code === 0) return { ...env, PATH: `${join(home, "bin")}:${env.PATH}` };
  const python = /py|pip|uv|conda|poetry/i.test(setup.join(" ")) || /\.py$|(?:^|\/)(?:pyproject\.toml|setup\.cfg|Pipfile)$|requirements/m.test(git(dir, ["ls-files"]));
  if (python) throw bad("base_not_measured", `cannot make a Python environment for the copy: ${errorLine(made)}`);
  return env;
}

/** An editable install makes Python in any folder import the user's checkout. Any check may start Python. */
function refuseEditablePython(roots, dir, commands, env) {
  // These tools make an environment per project folder, whatever is active.
  if (commands.length && commands.every((c) => /^(?:uvx?|tox|nox|hatch|pdm)$/.test(c[0]))) return;
  const script = `import glob,site,sys
from urllib.parse import unquote
user=[site.getusersitepackages()] if site.ENABLE_USER_SITE else []
for d in set(site.getsitepackages()+user+[p for p in sys.path if p.endswith("-packages")]):
    for f in glob.glob(d+"/*.pth")+glob.glob(d+"/*.egg-link")+glob.glob(d+"/__editable__*")+glob.glob(d+"/*.dist-info/direct_url.json"):
        try: print(f+"\\t"+" ".join(unquote(open(f, errors="ignore").read()).split("\\n")))
        except OSError: pass`;
  const names = naming(roots);
  for (const python of ["python3", "python"]) {
    const looked = spawnSync(python, ["-c", script], { cwd: dir, env, encoding: "utf8", maxBuffer: 2 ** 28 });
    const found = (looked.stdout || "").split("\n").map((l) => l.split("\t")).find(([, text = ""]) => names(text));
    if (found) throw bad("base_not_measured", `Python has this project installed in editable form (${found[0]}), so both sides would import your checkout. Set "setup" to the command that installs its packages, or run the checks with a tool that makes its own environment, such as "uv run"`);
  }
}

/** What a sparse or partial clone needs, so that the copy holds the same files as the user's. */
function matchClone(root, dir, commit) {
  if (tryGit(root, ["config", "--get-regexp", "^remote\\..*\\.promisor$"])) git(root, ["archive", "-o", join(dir, ".git/fetched.tar"), commit]);
  if (tryGit(root, ["config", "core.sparseCheckout"]) !== "true") return;
  const patterns = resolve(root, git(root, ["rev-parse", "--git-path", "info/sparse-checkout"]).trim());
  if (existsSync(patterns)) copyFileSync(patterns, join(dir, ".git/info/sparse-checkout"));
  for (const key of ["core.sparseCheckout", "core.sparseCheckoutCone"]) git(dir, ["config", key, tryGit(root, ["config", key]) || "false"]);
}

/**
 * Run `body` in a private copy of `commit`. The copy only reads the user's object store:
 * it is no worktree, so nothing here can touch their index, branches or worktree list.
 */
export async function withCopy(top, commit, { setup, commands = [] }, body) {
  armSignals();
  const root = realpathSync(top);
  const box = realpathSync(mkdtempSync(join(tmpdir(), "entropy-copy-")));
  live.copies.add(box);
  const dir = join(box, basename(box)); // Some tools take the folder's name for the project's, so each copy has its own.
  try {
    mkdirSync(dir);
    git(dir, ["init", "-q", "--template=", `--object-format=${git(root, ["rev-parse", "--show-object-format"]).trim()}`]);
    for (const folder of [".git/objects/info", ".git/info"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, ".git/objects/info/alternates"), `${resolve(root, git(root, ["rev-parse", "--git-path", "objects"]).trim())}\n`);
    const shallow = resolve(root, git(root, ["rev-parse", "--git-path", "shallow"]).trim());
    if (existsSync(shallow)) copyFileSync(shallow, join(dir, ".git/shallow"));
    for (const line of (tryGit(root, ["config", "--local", "--get-regexp", "^(core\\.(autocrlf|eol|symlinks|ignorecase)|filter\\.|user\\.)"]) || "").split("\n").filter(Boolean)) {
      git(dir, ["config", line.split(" ")[0], line.split(" ").slice(1).join(" ")]);
    }
    matchClone(root, dir, commit);
    git(dir, ["update-ref", "--no-deref", "HEAD", commit]);
    git(dir, ["reset", "-q", "--hard"]);
    clonePackages(root, dir, setup);
    const roots = [...new Set([root, top])];
    let env = copyEnv(roots, dir, setup);
    if (setup) {
      env = await ownPython(box, dir, env, setup);
      appendFileSync(join(dir, ".git/info/exclude"), "/.venv\n");
      const ran = await runArgv(setup, { cwd: dir, env, timeoutMs: 600_000 });
      const why = errorLine(ran);
      if (ran.code !== 0) throw bad("base_not_measured", `setup failed in a clean copy: ${why}${/\.venv\b/.test(why) && LACKS.test(why) ? "; there is no .venv until setup makes one" : ""}`);
      // Setup may have made a .venv. If not, the one above gets that name too, for checks that call `.venv/bin/python`.
      const [home, above] = [dir, box].map((d) => join(d, ".venv"));
      if (existsSync(above) && !lstatSync(home, { throwIfNoEntry: false })) symlinkSync(above, home);
      if (existsSync(join(home, "bin/python"))) env = activate(home, env);
    }
    refuseEditablePython(roots, dir, commands, env);
    return await body(dir, env);
  } finally {
    rmSync(box, { recursive: true, force: true, maxRetries: 3 });
    live.copies.delete(box);
  }
}

// ------------------------------------------------------------------ comparison

const FIX = /^(?:bug|hot)?fix(?:\([^)]*\))?!?:/i;
const MAX_FIXES = 5;
const copyOptions = (config) => ({ setup: config.setup, commands: config.checks.map((c) => c.argv) });

const count = (r) => (r.total || 0) - r.skipped;

/**
 * Each fix must bring a test that fails on the code just before it, and passes with it. Both
 * runs happen in copies: a test that fails in both only shows that a copy lacks something.
 */
async function proveFixes({ cwd, base, config, commits, out }) {
  const branch = tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) || "";
  const tests = config.checks.filter((c) => c.kind === "test");
  const others = config.checks.filter((c) => c.kind !== "test");
  const passed = (r) => r.status === "PASS";
  const failed = (r) => r.status === "FAIL";
  const changed = (from, to) => git(cwd, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "--diff-filter=d", "-z", from, to]).split("\0").filter(Boolean);
  let fixes = commits.filter((c) => FIX.test(c.subject)).map((c) => ({ name: c.subject, before: `${c.id}^`, after: c.id }));
  if (!fixes.length && /(?:^|\/)(?:bug|hot)?fix[/-]/.test(branch)) fixes = [{ name: branch, before: base.commit, after: "HEAD" }];
  fixes = fixes.map((f) => ({ ...f, files: changed(f.before, f.after) })).filter((f) => f.files.some((p) => isSource(p) && !isTestFile(p)));
  const unclear = (message) => out.warnings.push({ code: "fix-proof-unclear", message });
  if (fixes.length > MAX_FIXES) unclear(`only the latest ${MAX_FIXES} of ${fixes.length} fixes were tried on the old code`);
  for (const fix of fixes.slice(0, MAX_FIXES)) {
    const files = fix.files.filter((p) => isTestFile(p));
    if (!files.length) {
      const maybe = fix.files.find((p) => /(?<![a-z])(?:tests?|specs?)(?![a-z])|Tests?|Specs?/.test(basename(p)));
      out.warnings.push({ code: "fix-without-test", message: `"${fix.name}" changes code but no test, so nothing shows the fault or keeps it away${maybe ? `. If ${maybe} is a test, its name is not one this gate knows` : ""}` });
      continue;
    }
    const at = (ref) => git(cwd, ["rev-parse", ref]).trim();
    const code = fix.files.filter((p) => isSource(p) && !isTestFile(p));
    const runAll = (commit, overlay, checks = tests, without = []) => withCopy(cwd, commit, copyOptions(config), async (dir, env) => {
      if (overlay) git(dir, ["checkout", "-q", overlay, "--", ...files]);
      for (const path of without) rmSync(join(dir, path), { force: true });
      const results = [];
      for (const c of checks) results.push(await runCheck(c, config, dir, env));
      return results;
    });
    const ran = (results) => results.reduce((n, r) => n + count(r), 0);
    /**
     * A test that is wrong only in its types passes when run. Then a type checker or a build
     * complains about it on the old code. A check that was red without the test proves nothing.
     */
    const askOthers = async () => {
      const seen = others.length ? await runAll(at(fix.before), at(fix.after), others) : [];
      if (seen.every(passed)) return {};
      const alone = await runAll(at(fix.before), null, others);
      const fixed = await runAll(at(fix.after), null, others);
      if (seen.some((r, i) => failed(r) && passed(alone[i]) && passed(fixed[i]))) return { proven: true };
      // If a later commit made the check green, it does work in a copy, and the fault it reported was in the code.
      const works = fixed.every(passed) ? fixed : await runAll(at("HEAD"), null, others);
      const stuck = seen.find((r, i) => !passed(r) && !passed(works[i]));
      if (stuck) return { why: `the tests of "${fix.name}" pass on the code before it, and ${stuck.id} cannot say more, because it does not work in a clean copy (${stuck.reason}); "setup" can make what the copy lacks` };
      const names = files.map((p) => basename(p));
      const mixed = seen.find((r) => failed(r) && r.output.split("\n").some((l) => names.some((n) => l.includes(n)) && !l.includes('"compiler-artifact"')));
      return mixed ? { why: `the tests of "${fix.name}" pass on the code before it, and ${mixed.id} was red there without them too, so nobody can tell what it says about them` } : {};
    };
    try {
      const old = await runAll(at(fix.before), at(fix.after));
      if (old.some(failed)) {
        // Red on the old code and green on the new, with the same tests in both.
        const fixed = await runAll(at(fix.after), null);
        if (old.some((r, i) => failed(r) && passed(fixed[i]))) continue;
      }
      const { proven, why } = await askOthers();
      if (proven) continue;
      if (old.some(failed)) unclear(`the tests of "${fix.name}" fail in a clean copy even with the fix, so they prove nothing about it there`);
      else if (why) unclear(why);
      else if (old.every(passed) && ran(old) > ran(await runAll(at(fix.before)))) {
        // Before blaming the test, ask whether it loads this copy's code at all.
        const gone = await runAll(at(fix.before), at(fix.after), tests, code);
        if (gone.every(passed)) unclear(`the tests of "${fix.name}" pass even with the fixed files taken away, so they do not load them, or load them from somewhere else`);
        else out.findings.push({ check: "fix-proof", rule: "vacuous-fix", path: files[0], message: `the tests added by "${fix.name}" also pass on the code before it, and no other check complains about them there`, fix: "Write the test so that it, or a type check of it, fails without the fix." });
      } else unclear(`nothing shows that the changed tests of "${fix.name}" ran on the old code`);
    } catch (err) {
      if (err.code !== "base_not_measured") throw err;
      unclear(err.message);
    }
  }
}

/**
 * Rebuild this branch as it is now, committed or not, in `dir`, but with the marks that set tests
 * aside taken out. What still runs then shows whether the marks explain the whole drop. Returns how
 * many marks stayed, because lines went with them. Each of those explains one test.
 */
function liftMarks(cwd, base, change, marks, dir) {
  for (const { status, path } of change.files) {
    rmSync(join(dir, path), { recursive: true, force: true });
    if (status !== "D") cpSync(join(cwd, path), join(dir, path), { recursive: true, verbatimSymlinks: true });
  }
  const renamed = git(cwd, ["diff", "--no-ext-diff", "--find-renames", "--diff-filter=R", "--name-status", "-z", base.commit]).split("\0");
  let stayed = 0;
  for (const path of new Set(marks.map((m) => m.path))) {
    const before = renamed[renamed.indexOf(path) - 1] ?? path;
    if (tryGit(cwd, ["cat-file", "-e", `${base.commit}:${before}`]) === null) continue; // a new file set nothing aside
    const marked = new Set(marks.filter((m) => m.path === path).map((m) => m.line));
    const old = git(cwd, ["show", `${base.commit}:${before}`]).split("\n");
    const lines = readFileSync(join(cwd, path), "utf8").split("\n");
    const diff = git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "-U0", base.commit, "--", before, path]);
    // From the end, so that the line numbers above stay right.
    for (const hunk of [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].reverse()) {
      const [from, gone, to, added] = hunk.slice(1).map((n) => Number(n ?? 1));
      const at = Array.from({ length: added }, (_, i) => i).filter((i) => marked.has(to + i));
      // Lines changed one for one go back alone. A mark that took more lines goes with all of them.
      if (gone === added) for (const i of at) lines[to - 1 + i] = old[from - 1 + i];
      else if (gone > added) stayed += at.length;
      else if (at.length) lines.splice(to - 1, added, ...old.slice(from - 1, from - 1 + gone));
    }
    writeFileSync(join(dir, path), lines.join("\n"));
  }
  return stayed;
}

/** Run on the base what the head's result has to be held against: test counts, and what is red or slow. */
async function compareWithBase({ cwd, base, config, head, commits, change, out }) {
  const need = head.filter((r) => r.status === "FAIL" || r.status === "TIMEOUT" || (r.kind === "test" && r.total !== null));
  if (!need.length) return;
  const checkOf = (r) => config.checks.find((c) => c.id === r.id);
  const tests = [];
  await withCopy(cwd, base.commit, copyOptions(config), async (dir, env) => {
    for (const r of need) {
      const b = await runCheck(checkOf(r), config, dir, env);
      const lacks = b.status === "FAIL" && (onlyThere(b.output, r.output, dir) || (b.total === 0 && r.total > 0 && "no test ran there"));
      // Then the copy fails for a reason of its own, which does not show that the base is red as well.
      if (lacks && r.status === "FAIL") Object.assign(b, { status: "ERROR", reason: `the copy lacks something; "setup" can make it: ${lacks}` });
      r.base = { status: b.status, total: b.total, skipped: b.skipped };
      if (r.status === "TIMEOUT" && b.status === "PASS") Object.assign(r, { status: "FAIL", reason: "timeout_fail", tail: `${r.id} finished on the base and now runs out of time` });
      if (b.status === "ERROR" && r.status === "FAIL") out.warnings.push({ code: "base-not-measured", message: `nothing shows whether ${r.id} was red before this change: ${b.reason}` });
      if (r.kind === "test" && r.total) tests.push({ r, b, lacks });
    }
  });
  // On a red base, a test or a group set aside with a written reason is the way on, not a loss.
  const marks = out.warnings.filter((w) => w.rule === "test-off");
  const lifted = new Map();
  const red = tests.filter(({ r, b }) => b.status === "FAIL" && count(b) > count(r));
  if (marks.length && red.length) {
    try {
      await withCopy(cwd, git(cwd, ["rev-parse", "HEAD"]).trim(), copyOptions(config), async (dir, env) => {
        const stayed = liftMarks(cwd, base, change, marks, dir);
        for (const { r } of red) lifted.set(r.id, count(await runCheck(checkOf(r), config, dir, env)) + stayed);
      });
    } catch (err) {
      if (err.code !== "base_not_measured") throw err; // Without this answer the drop stands.
    }
  }
  const note = commits.map((c) => /^Tests-Removed:\s*(\S.{4,})$/im.exec(c.body)?.[1]).find(Boolean);
  for (const { r, b, lacks } of tests) {
    const whole = lifted.get(r.id);
    const message = `${r.id} ran ${count(r)} tests, the base ran ${count(b)}`;
    const why = lacks ? `${b.reason}; the copy may lack something: ${lacks}` : b.reason;
    if (whole >= count(b)) {
      out.warnings.push({ code: "tests-set-aside", message: `${count(b) - count(r)} test(s) of ${r.id} set aside by ${marks.length} mark(s) with a written reason, since it does not pass in a clean copy of the base (${why}); a person must agree` });
      continue;
    }
    if (b.status !== "PASS" && r.status !== "FAIL") out.warnings.push({ code: "base-not-measured", message: `${r.id} does not pass in a clean copy of the base (${why}), so check yourself that no test was dropped` });
    if (count(b) <= count(r)) continue;
    if (note) out.warnings.push({ code: "tests-dropped", message: `${message}; reason given: ${note}` });
    else out.findings.push({ check: r.id, rule: "tests-dropped", path: "", message: whole === undefined ? message : `${message}. The marks that set tests aside do not explain it all: ${count(b) - whole} went some other way`, fix: "Restore the tests, or add a commit line `Tests-Removed: <reason>`." });
  }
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
  const report = { verdict: "ERROR", reason: "", exit_code: EXIT.ERROR, head: null, base: null, base_ref: null, tree: null, dirty: null, rules_from: null, started_at: new Date().toISOString(), node: process.version, checks: [], findings: [], warnings: [], diff: { files: 0, lines: 0 } };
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
      const out = { findings: report.findings, warnings: report.warnings };
      try {
        await compareWithBase({ cwd, base, config, head, commits, change, out });
      } catch (err) {
        if (err.code !== "base_not_measured") throw err;
        report.warnings.push({ code: "base-not-measured", message: `${err.message}. Until then, test counts are not compared with the base` });
      }
      // A red branch has something to repair first, so the slower question can wait.
      if (head.every((r) => r.status === "PASS")) await proveFixes({ cwd, base, config, commits, out });
    }
    const red = head.filter((r) => r.status === "FAIL");
    const redBefore = red.filter((r) => r.base?.status === "FAIL");
    for (const r of red) report.findings.push({ check: r.id, rule: r.reason, path: "", message: `${r.id} is red\n${r.tail.replace(/^/gm, "          | ")}`, fix: `Run: ${r.argv.join(" ")}` });
    report.checks = head.map(({ tail, output, ...rest }) => rest);

    const stuck = head.find((r) => r.status === "ERROR" || r.status === "TIMEOUT");
    const other = report.findings.length > red.length;
    if (stuck) finish("ERROR", stuck.reason, `${stuck.id}: ${stuck.tail}`);
    else if (redBefore.length && redBefore.length === red.length && !other) {
      finish("BASE_RED", "base_red", `${red.map((r) => r.id).join(", ")} also fails in a clean copy of the base. No program can be sure which failure is the old one, so this is not a pass. Repair the base, or skip each old failure with \`reason: <why>\` on its line, so that the suite is green and a new failure shows.`);
    } else if (report.findings.length) finish("FAIL", report.findings[0].rule);
    else finish("PASS", "ok");

    if (advise) {
      const advisor = config.advisor || (readIf(cwd, CONFIG) ? JSON.parse(readIf(cwd, CONFIG)).advisor : null);
      if (!advisor) report.advice = "no advisor is set in gate.json";
      else {
        const ran = await runArgv(advisor, { cwd, input: JSON.stringify(report), timeoutMs: 600_000 });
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
  const at = lines.findIndex((l) => /error|exception|not found|no such/i.test(l) && !/^at /.test(l));
  if (at < 0) return lines.at(-1) || `exit ${ran.code}`;
  return /^(?:caused? by|cause|reason)\b/i.test(lines[at + 1] || "") ? `${lines[at]} (${lines[at + 1]})` : lines[at];
}

/** Kept inside .git, so it is never committed and never changes the tree it describes. */
export const lastRunPath = (cwd) => resolve(cwd, git(cwd, ["rev-parse", "--git-path", "entropy-last-run.json"]).trim());

export const summaryLine = (r) =>
  `gate: ${r.verdict} (${r.reason}) head=${(r.head || "none").slice(0, 12)} base=${r.base_ref || "none"}@${(r.base || "none").slice(0, 7)} tree=${(r.tree || "none").slice(0, 12)}${r.dirty ? " dirty" : ""}`;

function printReport(r) {
  for (const c of r.checks) {
    const count = c.total === null ? "count unknown" : `${c.total - c.skipped} ran${c.estimated ? " (estimated from files)" : ""}, ${c.skipped} skipped`;
    const was = c.base && c.base.total !== null ? `, base ran ${c.base.total - c.base.skipped}` : "";
    console.log(`  ${c.status.padEnd(10)} ${c.id}: ${count}${was}`);
  }
  console.log(`  scanned ${r.diff.lines} added lines in ${r.diff.files} files; rules from ${r.rules_from}`);
  for (const f of r.findings) console.log(`  FINDING ${f.path ? `${f.path}${f.line ? `:${f.line}` : ""} ` : ""}[${f.rule}] ${f.message}\n          fix: ${f.fix}${f.safe_id ? ` If it is known to be harmless, add "${f.safe_id}" to known_safe.` : ""}`);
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
