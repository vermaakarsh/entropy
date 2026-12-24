import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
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

describe("each side runs its own code", () => {
  const workspace = (cost) => ({
    "packages/lib/package.json": '{"name":"lib","type":"module","main":"i.js"}', "packages/lib/i.js": `export const cost = ${cost};\n`,
  });
  const link = (dir) => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync("../packages/lib", join(dir, "node_modules/lib"));
  };
  it("follows a workspace link to the copy's own package", () => {
    const dir = repo({ ...workspace(10), "eval.mjs": 'import { cost } from "lib";\nconsole.log(cost);\n' }, workspace(1000));
    link(dir);
    const r = climb(dir);
    assert.equal(r.before, 10, r.text);
    assert.equal(r.verdict, "REVERT");
    const test = 'import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { cost } from "lib";\nit("cost stays 10", () => assert.equal(cost, 10));\n';
    const gated = repo({ ...workspace(10), "a.test.mjs": test, ".entropy/gate.json": config() }, workspace(1000));
    link(gated);
    assert.equal(runNode([GATE, "run", "--cwd", gated]).code, 1, "a new failure was called an old one");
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
