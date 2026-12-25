import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const GATE = join(REPO_ROOT, "scripts/gate.mjs");
const CLIMB = join(REPO_ROOT, "scripts/climb.mjs");
const readKnob = 'import { readFileSync } from "node:fs";\nconsole.log(Number(readFileSync("knob", "utf8")));\n';
const spec = { id: "x1", hypothesis: "h", change: "c", direction: "lower", min_effect: 1, runs: 3, base: "main", metric: ["node", "eval.mjs"], harness: ["eval.mjs"], guard: ["node", "-e", "0"] };

function repo(base, head = {}) {
  const dir = tmpDir("cp-");
  for (const [p, t] of Object.entries({ ".gitignore": "node_modules\nbuild/\n", ...base })) write(dir, p, t);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  git(dir, ["config", "user.name", "Entropy Test"]);
  save(dir, "base");
  git(dir, ["switch", "-c", "try"]);
  for (const [p, t] of Object.entries(head)) write(dir, p, t);
  save(dir, "try");
  return dir;
}
const save = (dir, m) => (git(dir, ["add", "-A"]), git(dir, ["commit", "--allow-empty", "-m", m]));
const specFile = (more) => {
  const dir = tmpDir("spec-");
  write(dir, "s.json", JSON.stringify({ ...spec, ...more }));
  return join(dir, "s.json");
};
const climb = (dir, more = {}, cwd = dir) => {
  const r = runNode([CLIMB, specFile(more), "--json"], cwd);
  return { code: r.code, text: r.stdout + r.stderr, ...(r.stdout ? JSON.parse(r.stdout) : {}) };
};
const config = (more) => JSON.stringify({ version: 1, min_count: 1, checks: [{ id: "test", kind: "test", argv: ["node", "--test", "--test-reporter=tap", "a.test.mjs"], parser: "node-test" }], ...more });
const passing = 'import { it } from "node:test";\nit("a", () => {});\n';

describe("the user's own files are never touched", () => {
  it("does not let setup reach the installed packages", () => {
    // Stands in for `npm ci`, which empties node_modules before it installs.
    const wipe = 'import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";\nif (existsSync("node_modules")) for (const n of readdirSync("node_modules")) rmSync("node_modules/" + n, { recursive: true });\nmkdirSync("node_modules/dep", { recursive: true });\n';
    const dir = repo({ "eval.mjs": readKnob, knob: "10", "ci.mjs": wipe, "a.test.mjs": passing, ".entropy/gate.json": config({ setup: ["node", "ci.mjs"] }) }, { knob: "5" });
    write(dir, "node_modules/precious/index.js", "1\n");
    assert.equal(runNode([GATE, "run", "--cwd", dir]).code, 0);
    assert.ok(existsSync(join(dir, "node_modules/precious/index.js")), "the gate's setup reached the real packages");
    assert.equal(climb(dir, { setup: ["node", "ci.mjs"] }).verdict, "KEEP");
    assert.ok(existsSync(join(dir, "node_modules/precious/index.js")), "climb's setup reached the real packages");
  });

  it("leaves the worktree list alone, also one that is unreachable right now", () => {
    const dir = repo({ "eval.mjs": readKnob, knob: "10", "a.test.mjs": passing, ".entropy/gate.json": config() }, { knob: "5" });
    const disk = tmpDir("disk-");
    git(dir, ["worktree", "add", "-q", join(disk, "other"), "main"]);
    renameSync(join(disk, "other"), join(disk, "unplugged"));
    const before = git(dir, ["worktree", "list"]);
    runNode([GATE, "run", "--cwd", dir]);
    climb(dir);
    assert.equal(git(dir, ["worktree", "list"]), before);
    renameSync(join(disk, "unplugged"), join(disk, "other"));
    git(join(disk, "other"), ["status"]);
  });

  it("cleans up and stops the metric when interrupted", async () => {
    const dir = repo({ "eval.mjs": 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PID_FILE, String(process.pid));\nsetInterval(() => {}, 1000);\n', knob: "1" }, { knob: "2" });
    const pidFile = join(tmpDir("pid-"), "pid");
    const temp = tmpDir("own-temp-"); // Its own, so that suites running beside this one do not count.
    const child = spawn(process.execPath, [CLIMB, specFile({}), "--cwd", dir], { env: { ...process.env, PID_FILE: pidFile, TMPDIR: temp }, stdio: "ignore" });
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 25));
    const metric = Number(readFileSync(pidFile, "utf8"));
    child.kill("SIGINT");
    const code = await new Promise((r) => child.on("exit", (c) => r(c)));
    assert.equal(code, 130);
    await new Promise((r) => setTimeout(r, 100));
    assert.throws(() => process.kill(metric, 0), /ESRCH/, "the metric is still running");
    assert.deepEqual(readdirSync(temp).filter((n) => n.startsWith("entropy-")), []);
  });
});

describe("a copy has an environment of its own", () => {
  const have = (tool) => !spawnSync(tool, ["--version"]).error;
  const withEnv = (dir, env, more = {}) => {
    const r = spawnSync(process.execPath, [CLIMB, specFile(more), "--json"], { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: "", ...env } });
    return { code: r.status, text: r.stdout + r.stderr, ...(r.stdout ? JSON.parse(r.stdout) : {}) };
  };

  it("inherits nothing that points at the checkout, and no shared place to build or install", () => {
    const show = 'const e = process.env;\nconst bad = Object.entries(e).filter(([k, v]) => v.replaceAll(process.argv[2] + "-tools", "").includes(process.argv[2]) || ["VIRTUAL_ENV", "CONDA_PREFIX", "UV_PROJECT_ENVIRONMENT", "PIP_TARGET", "PIP_PREFIX", "UV_PYTHON", "UV_SYSTEM_PYTHON", "PIP_BREAK_SYSTEM_PACKAGES", "POETRY_VIRTUALENVS_PATH"].includes(k)).map(([k]) => k);\nif (!e.CARGO_TARGET_DIR.startsWith(process.cwd())) bad.push("CARGO_TARGET_DIR");\nfor (const k of ["API_KEY_FOR_EVAL", "PIP_INDEX_URL", "CARGO_HOME", "GOOGLE_APPLICATION_CREDENTIALS", "NODE_OPTIONS"]) if (!e[k]) bad.push(k);\nif (!e.PATH.includes("-tools/bin")) bad.push("a neighbour on PATH");\nif (bad.length) throw new Error("leaks: " + bad.join());\nconsole.log(1);\n';
    const dir = realpathSync(repo({ "show.mjs": show, "only-here.txt": "1\n" }, { "only-here.txt": "2\n" }));
    const env = { PYTHONPATH: `${dir}/src:/opt/other`, NODE_PATH: `${dir}/lib`, MY_CONFIG: `${dir}/config.toml`, VIRTUAL_ENV: "/somewhere/venv", CONDA_PREFIX: "/somewhere/conda", UV_PROJECT_ENVIRONMENT: "/somewhere/uv", PIP_TARGET: "/somewhere/pip", PIP_PREFIX: "/somewhere/pip", CARGO_TARGET_DIR: "/somewhere/target", UV_PYTHON: "/somewhere/bin/python", UV_SYSTEM_PYTHON: "1", PIP_BREAK_SYSTEM_PACKAGES: "1", POETRY_VIRTUALENVS_PATH: "/somewhere/poetry", API_KEY_FOR_EVAL: "kept", PIP_INDEX_URL: "https://pypi.example.test/simple", CARGO_HOME: "/somewhere/cargo", GOOGLE_APPLICATION_CREDENTIALS: "/somewhere/key.json", NODE_OPTIONS: "--no-warnings", PATH: `${process.env.PATH}:${dir}-tools/bin` };
    const r = withEnv(dir, env, { metric: ["node", "show.mjs", dir.split("/").pop()], harness: ["show.mjs"] });
    assert.doesNotMatch(r.text, /leaks/);
    assert.match(r.reasons.join(), /never reached/, "the metric ran on both sides");
  });

  it("installs Python packages into the copy, not into the active environment", { skip: !have("python3") && "python3 is not installed" }, () => {
    const pkg = (version) => ({ "dep/setup.py": `from setuptools import setup\nsetup(name="entropy-dep", version="${version}", py_modules=["entropy_dep"])\n`, "dep/entropy_dep.py": `V = ${version}\n` });
    // No index and no build tools needed: the "installer" writes where the active Python keeps packages.
    const install = 'import shutil, sysconfig\nshutil.copy("dep/entropy_dep.py", sysconfig.get_paths()["purelib"])\n';
    for (const list of ["requirements.txt", "backend/requirements.txt", "requirements/base.txt"]) {
      const folder = list.startsWith("backend") ? "backend/" : "";
      const files = { [list]: "", "package.json": '{"name":"m"}', [`${folder}install.py`]: install, [`${folder}eval.py`]: "import entropy_dep\nprint(entropy_dep.V)\n" };
      const dir = repo({ ...pkg("10"), ...files }, pkg("5"));
      const venv = join(tmpDir("venv-"), "v");
      execFileSync("python3", ["-m", "venv", "--without-pip", venv]);
      const bin = join(venv, "bin");
      execFileSync(join(bin, "python3"), [`${folder}install.py`], { cwd: dir });
      const r = withEnv(dir, { VIRTUAL_ENV: venv, PATH: `${bin}:${process.env.PATH}` }, { setup: ["python3", `${folder}install.py`], metric: ["python3", `${folder}eval.py`], harness: [`${folder}eval.py`] });
      assert.deepEqual([r.before, r.after, r.verdict], [10, 5, "KEEP"], `${list}: ${r.text}`);
      assert.equal(execFileSync(join(bin, "python3"), ["-c", "import entropy_dep; print(entropy_dep.V)"], { encoding: "utf8" }).trim(), "5", `${list}: the active environment was changed`);
    }
  });

  it("starts setup without a ready-made .venv, and then uses the one that setup made", { skip: !have("python3") && "python3 is not installed" }, () => {
    const prefix = (where) => `import os, sys\nassert os.path.realpath(sys.prefix) == os.path.realpath(${where}), sys.prefix\nassert not os.popen("git status --porcelain").read()\nprint(float(open("knob").read()))\n`;
    const measure = (where, setup) => withEnv(repo({ "eval.py": prefix(where), knob: "10" }, { knob: "5" }), {}, { setup, metric: ["python3", "eval.py"], harness: ["eval.py"] });
    const none = measure('os.path.join(os.path.dirname(os.getcwd()), ".venv")', ["node", "-e", "0"]);
    assert.equal(none.verdict, "KEEP", none.text);
    // As `uv venv` and a Makefile's `.venv` target do: neither goes on when there is one.
    const made = measure('".venv"', ["sh", "-c", "test ! -e .venv && python3 -m venv --without-pip .venv"]);
    assert.equal(made.verdict, "KEEP", made.text);
    // A check may name the .venv that every checkout of this project has, though setup only installs.
    const named = withEnv(repo({ "eval.py": prefix('".venv"'), knob: "10" }, { knob: "5" }), {}, { setup: ["python3", "-c", "import sys; assert sys.prefix != sys.base_prefix"], metric: [".venv/bin/python", "eval.py"], harness: ["eval.py"] });
    assert.equal(named.verdict, "KEEP", named.text);
    assert.match(measure('".venv"', [".venv/bin/pip", "--version"]).reasons.join(), /no \.venv until setup makes/);
    const cause = measure('".venv"', ["sh", "-c", "echo 'error: Failed to create it' >&2; echo '  cause: it exists already' >&2; exit 2"]);
    assert.match(cause.reasons.join(), /Failed to create it.*it exists already/);
  });

  it("refuses an editable install however the tests are started", { skip: !have("python3") && "python3 is not installed" }, () => {
    for (const at of ["", "backend/"]) {
      const dir = repo({ [`${at}pyproject.toml`]: "", [`${at}src/demo.py`]: "V = 10\n", [`${at}eval.py`]: "import demo\nprint(demo.V)\n", Makefile: `score:\n\t@python3 ${at}eval.py\n` }, { [`${at}src/demo.py`]: "V = 1000\n" });
      const venv = join(tmpDir("venv-"), "v");
      execFileSync("python3", ["-m", "venv", "--without-pip", venv]);
      const python = join(venv, "bin/python3");
      const site = execFileSync(python, ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { encoding: "utf8" }).trim();
      writeFileSync(join(site, "demo.pth"), `${realpathSync(dir)}/${at}src\n`);
      const env = { VIRTUAL_ENV: venv, PATH: `${join(venv, "bin")}:${process.env.PATH}` };
      for (const metric of [["python3", `${at}eval.py`], ["make", "score"]]) {
        const r = withEnv(dir, env, { id: metric[0], metric, harness: [`${at}eval.py`, "Makefile"] });
        assert.equal(r.verdict, "INVALID", r.text);
        assert.match(r.reasons.join(), /editable/);
      }
      // The way on that the message names: an environment of the copy's own, where nothing is editable.
      const own = 'import os, sysconfig\nopen(os.path.join(sysconfig.get_paths()["purelib"], "own.pth"), "w").write(os.path.abspath("' + at + 'src") + "\\n")\n';
      const r = withEnv(dir, env, { id: "own", metric: ["python3", `${at}eval.py`], harness: [`${at}eval.py`], setup: ["python3", "-c", own] });
      assert.deepEqual([r.before, r.after, r.verdict], [10, 1000, "REVERT"], r.text);
    }
  });

  it("keeps installed packages when setup makes something else", () => {
    const dir = repo({ "eval.mjs": 'import "dep";\nimport { readFileSync } from "node:fs";\nreadFileSync("weights.bin");\nconsole.log(Number(readFileSync("knob", "utf8")));\n', knob: "10" }, { knob: "5" });
    write(dir, "node_modules/dep/package.json", '{"name":"dep","main":"i.js"}');
    write(dir, "node_modules/dep/i.js", "");
    const r = climb(dir, { setup: ["node", "-e", 'require("fs").writeFileSync("weights.bin", "w")'] });
    assert.equal(r.verdict, "KEEP", r.text);
    const changed = repo({ "eval.mjs": readKnob, knob: "10", "package-lock.json": "1" }, { knob: "5", "package-lock.json": "2" });
    write(changed, "node_modules/dep/i.js", "");
    assert.match(climb(changed).reasons.join(), /dependencies.*setup/, "both sides would get the new version's packages");
  });

  it("asks for setup whenever the installed packages may differ, and not for other edits", () => {
    const edit = (path, before, after) => climb(repo({ "eval.mjs": readKnob, knob: "10", [path]: before }, { knob: "5", [path]: after }));
    const pkg = (more) => JSON.stringify({ name: "x", version: "1.0.0", dependencies: { a: "1" }, ...more });
    const project = (more) => `[project]\nname = "x"\nversion = "1"\ndependencies = ["a==1"]\n${more}`;
    for (const [path, before, after] of [
      ["requirements/base.txt", "a==1\n", "a==2\n"], ["gpu_requirements.txt", "a==1\n", "a==2\n"], ["dev-requirements.txt", "a", "b"], ["requirements/prod/base.txt", "a", "b"], ["pylock.toml", "a", "b"], ["pylock.dev.toml", "a", "b"], ["pixi.toml", "a", "b"],
      ["conda.yaml", "a", "b"], ["conda-lock.yml", "a", "b"], ["environment-gpu.yml", "dependencies:\n  - a=1\n", "dependencies:\n  - a=2\n"], ["env.yml", "dependencies:\n  - a=1\n", "dependencies:\n  - a=2\n"], ["deps/list.txt", "a==1\n", "a==2\n"], ["min-constraints.txt", "a", "b"], ["api/requirements-dev.in", "a\n", "b\n"], ["Pipfile", "a", "b"], ["environment.yml", "a", "b"], ["pdm.lock", "a", "b"], ["setup.py", "a", "b"],
      ["pyproject.toml", project(""), project("").replace("a==1", "a==2")], ["package.json", pkg(), pkg({ dependencies: { a: "2" } })], ["web/package.json", pkg(), pkg({ overrides: { b: "1" } })],
    ]) assert.match(edit(path, before, after).reasons.join(), /dependencies.*setup/, path);
    for (const [path, before, after] of [
      ["package.json", pkg(), pkg({ version: "1.0.1", scripts: { a: "b" } })], ["pyproject.toml", project("[tool.ruff]\nline-length = 1\n"), project("[tool.ruff]\nline-length = 2\n").replace('version = "1"', 'version = "2"')], ["go.mod", "a", "b"], ["envoy.yaml", "port: 1\n", "port: 2\n"], ["k8s/environment-prod.yaml", "replicas: 1\n", "replicas: 2\n"], ["requirements/login/story.md", "a\n", "b\n"], ["prompts/rules.txt", "Answer 1 thing\n", "Answer 2 things\n"],
    ]) assert.equal(edit(path, before, after).verdict, "KEEP", path);
  });
});

describe("each side runs its own code", () => {
  const workspace = (cost) => ({
    "packages/lib/package.json": '{"name":"lib","type":"module","main":"i.js"}', "packages/lib/i.js": `export const cost = ${cost};\n`,
  });
  const link = (dir) => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync("../packages/lib", join(dir, "node_modules/lib"));
  };
  it("gives the copy its own packages, tools and nested folders, and keeps its writes there", () => {
    const base = {
      "packages/tool/package.json": '{"name":"tool","type":"module"}', "packages/tool/bin.js": "#!/usr/bin/env node\nconsole.log(10);\n", "packages/app/keep.txt": "",
      "eval.mjs": 'import { execFileSync } from "node:child_process";\nimport { mkdirSync, readFileSync, writeFileSync } from "node:fs";\nmkdirSync("node_modules/.tmp", { recursive: true });\nwriteFileSync("node_modules/.tmp/state", "from a copy");\nwriteFileSync("node_modules/dep/generated.js", "from a copy");\nreadFileSync("packages/app/node_modules/nested/i.js");\nconsole.log(Number(execFileSync(process.execPath, ["node_modules/.bin/tool"], { encoding: "utf8" })));\n',
    };
    const dir = repo(base, { "packages/tool/bin.js": "#!/usr/bin/env node\nconsole.log(1000);\n" });
    write(dir, "node_modules/dep/generated.js", "mine");
    write(dir, "node_modules/.tmp/state", "mine");
    write(dir, "packages/app/node_modules/nested/i.js", "");
    mkdirSync(join(dir, "node_modules/.bin"));
    symlinkSync("../../packages/tool/bin.js", join(dir, "node_modules/.bin/tool"));
    const r = climb(dir);
    assert.deepEqual([r.before, r.after, r.verdict], [10, 1000, "REVERT"], r.text);
    assert.equal(readFileSync(join(dir, "node_modules/dep/generated.js"), "utf8"), "mine");
    assert.equal(readFileSync(join(dir, "node_modules/.tmp/state"), "utf8"), "mine");
  });

  it("refuses to measure when an installed package leads back to the checkout", () => {
    const dir = repo({ "eval.mjs": readKnob, knob: "10" }, { knob: "5" });
    mkdirSync(join(dir, "node_modules"));
    mkdirSync(join(dir, "lib"));
    symlinkSync(join(dir, "lib"), join(dir, "node_modules/lib")); // absolute, so a clone would still point here
    const r = climb(dir);
    assert.equal(r.verdict, "INVALID", r.text);
    assert.match(r.reasons.join(), /setup/);
  });

  it("follows a workspace link to the copy's own package", () => {
    const dir = repo({ ...workspace(10), "eval.mjs": 'import { cost } from "lib";\nconsole.log(cost);\n' }, workspace(1000));
    link(dir);
    const r = climb(dir);
    assert.equal(r.before, 10, r.text);
    assert.equal(r.verdict, "REVERT");
    const test = 'import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { cost } from "lib";\nit("cost stays 10", () => assert.equal(cost, 10));\n';
    const gated = repo({ ...workspace(10), "a.test.mjs": test, ".entropy/gate.json": config() }, workspace(1000));
    link(gated);
    const r2 = runNode([GATE, "run", "--cwd", gated]);
    assert.equal(r2.code, 1, r2.stdout);
  });

  it("measures the commit, not what lies in the checkout", () => {
    const evalBuild = 'import { existsSync, readFileSync } from "node:fs";\nconsole.log(Number(readFileSync(existsSync("build/knob") ? "build/knob" : "knob", "utf8")));\n';
    const dir = repo({ "eval.mjs": evalBuild, knob: "10" }, { knob: "20" });
    write(dir, "build/knob", "5");
    assert.equal(climb(dir).verdict, "REVERT");
    git(dir, ["switch", "main"]);
    const same = climb(dir, { id: "x2" });
    assert.equal(same.verdict, "INVALID");
    assert.match(same.reasons.join(), /same commit/);
  });

  it("does not let the guard change what is measured", () => {
    const dir = repo({ "eval.mjs": readKnob, knob: "10", "guard.mjs": 'import { writeFileSync } from "node:fs";\nwriteFileSync("knob", "2");\n' }, { knob: "30" });
    assert.equal(climb(dir, { guard: ["node", "guard.mjs"] }).verdict, "REVERT");
    assert.equal(git(dir, ["status", "--porcelain", "--", ":/knob"]).trim(), "");
  });

  it("means the same thing from a subfolder", () => {
    const dir = repo({ "eval.mjs": readKnob, knob: "10", "pkg/eval.mjs": readKnob, "pkg/knob": "100", "a.test.mjs": passing, ".entropy/gate.json": config() }, { knob: "20" });
    assert.equal(climb(dir, {}, join(dir, "pkg")).verdict, "REVERT");
    assert.equal(existsSync(join(dir, "pkg/.entropy")), false);
    const r = runNode([GATE, "run", "--cwd", join(dir, "pkg")]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });
});
