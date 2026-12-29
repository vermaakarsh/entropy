import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { detectPackageManager, discover, parseOutput, resolveBase } from "../scripts/gate.mjs";
import { cleanEnv } from "../scripts/rules.mjs";
import { copyFixture, git, initGit, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

describe("gate helpers", () => {
  it("rejects unsafe refs", () => {
    const dir = copyFixture("green-node");
    initGit(dir);
    for (const ref of ["-evil", "--upload-pack=x", "foo;rm", "HEAD;touch pwned", ""]) {
      assert.throws(() => resolveBase(dir, ref), /not a commit/, ref);
    }
    assert.match(resolveBase(dir, "HEAD").commit, /^[0-9a-f]{40}$/);
  });

  it("prefers packageManager over lockfiles", () => {
    const dir = tmpDir();
    write(dir, "package.json", JSON.stringify({ packageManager: "pnpm@9.0.0" }));
    write(dir, "bun.lock", "");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    assert.equal(detectPackageManager(dir, pkg), "pnpm");
  });

  it("detects bun.lock and bun.lockb", () => {
    const a = tmpDir();
    write(a, "bun.lock", "");
    assert.equal(detectPackageManager(a, {}), "bun");
    const b = tmpDir();
    write(b, "bun.lockb", "");
    assert.equal(detectPackageManager(b, {}), "bun");
  });

  it("treats zero node tests as ineffective", () => {
    const parsed = parseOutput({ parser: "node-test" }, { stdout: "# tests 0\n# skipped 0\n# todo 0\n", stderr: "" }, "/tmp");
    assert.equal(parsed.total - parsed.skipped, 0);
  });

  it("treats all-skipped node tests as ineffective", () => {
    const parsed = parseOutput({ parser: "node-test" }, { stdout: "# tests 2\n# skipped 2\n# todo 0\n", stderr: "" }, "/tmp");
    assert.equal(parsed.total - parsed.skipped, 0);
  });

  it("strips nested node:test context from child env", () => {
    process.env.GIT_DIR = "/somewhere/else";
    const env = cleanEnv({ KEEP: "1" });
    delete process.env.GIT_DIR;
    assert.equal(env.NODE_TEST_CONTEXT, undefined);
    assert.equal(env.GIT_DIR, undefined, "a git hook must not redirect our own git calls");
    assert.equal(env.KEEP, "1");
  });

  it("reads how much ran and how much was skipped from each tool's own output", () => {
    const read = (parser, stdout) => {
      const { total, skipped } = parseOutput({ parser }, { stdout, stderr: "" }, REPO_ROOT);
      return [total, skipped];
    };
    assert.deepEqual(read("node-test", "ℹ tests 3\nℹ skipped 1\nℹ todo 0\n"), [3, 1]);
    assert.deepEqual(read("node-test", "# tests 3\n# skipped 0\n# tests 1\n# skipped 1\n"), [4, 1], "every workspace counts");
    // Node counts no suite that is skipped as a whole. Its two formats mark one differently.
    assert.deepEqual(read("node-test", "ok 1 - a # SKIP why\nok 2 - suite # SKIP\nok 3 - says \\# SKIP\n# tests 2\n# skipped 1\n"), [3, 2]);
    assert.deepEqual(read("node-test", "﹣ a (1ms) # why\n  ﹣ suite (1ms) # needs net\nok 1 - printed # SKIP\nℹ tests 2\nℹ skipped 1\n"), [3, 2]);
    assert.deepEqual(read("node-test", "Test Suites: 9 passed, 9 total\nTests:       1 failed, 2 skipped, 3 passed, 6 total\n"), [6, 2]);
    assert.deepEqual(read("node-test", "      Tests  1 failed | 4 passed | 1 skipped (6)\n"), [6, 1]);
    assert.deepEqual(read("node-test", "  5 passing (3ms)\n  2 pending\n  1 failing\n"), [8, 2]);
    assert.deepEqual(read("pytest", "1 failed, 4 passed, 2 skipped in 0.1s\n"), [7, 2]);
    assert.deepEqual(read("pytest", "!!!!! Interrupted: 1 error during collection !!!!!\n1 error in 0.1s\n"), [1, 0], "said twice, counted once");
    assert.deepEqual(read("pytest", "Results (0.05s):\n       5 passed\n"), [5, 0], "a plugin's own summary");
    assert.deepEqual(read("unittest", "Ran 5 tests in 0.1s\n\nOK (skipped=2)\n"), [5, 2]);
    assert.deepEqual(read("cargo-test", "running 3 tests\ntest result: ok. 2 passed; 0 failed; 1 ignored; 0 measured\nrunning 2 tests\n"), [5, 1]);
    assert.deepEqual(read("go-test-json", '{"Action":"fail","Package":"p","Test":"T"}\n{"Action":"skip","Package":"p","Test":"U"}\n'), [2, 1]);
  });

  it("takes a unittest class that skips itself for no test, and a test with skipped parts for one", () => {
    const read = (lines, summary) => {
      const { total, skipped } = parseOutput({ parser: "unittest" }, { stdout: "", stderr: [...lines, "", "-".repeat(70), ...summary].join("\n") }, REPO_ROOT);
      return { ran: total - skipped, skipped };
    };
    const lines = [
      "test_a (test_x.A.test_a) ... ok",
      "test_parts (test_x.A.test_parts) ... ",
      "  test_parts (test_x.A.test_parts) (i=1) ... skipped 'no net'",
      "  test_parts (test_x.A.test_parts) (i=2) ... skipped 'no net'",
      "  test_parts (test_x.A.test_parts) (i=3) ... skipped 'no net'",
      "test_told (test_x.A.test_told)",
      "Says what it does. ... ",
      "  test_told (test_x.A.test_told) [first] (i=1)",
      "Says what it does. ... skipped 'no net'",
      "  test_told (test_x.A.test_told) [first] (i=2)",
      "Says what it does. ... skipped \"it's off\"",
      "test_whole (test_x.A.test_whole) ... skipped 'later'",
      "connecting",
      "setUpClass (test_x.B) ... skipped 'no db'",
      "setUpModule (test_y) ... skipped 'no db'",
      "test_a (test_x.C.test_a) ... ok",
      "tearDownClass (test_x.C) ... skipped 'late'",
    ];
    assert.deepEqual(read(lines, ["Ran 5 tests in 0.1s", "", "OK (skipped=9)"]), { ran: 2, skipped: 9 });
    // What a test prints itself is no reason to count one more.
    const printed = ["test_a (test_x.A.test_a) ... skipped 'a.txt'", "skipped 'b.txt'", "Loading ... ok", "skipped 'later'"];
    assert.deepEqual(read(printed, ["Ran 1 test in 0.1s", "", "OK (skipped=1)"]), { ran: 0, skipped: 1 });
    // Classes made by one function share a name. Each of their tests begins with a line of its own.
    const twin = ["test_a (test_x.make.<locals>.T.test_a) ... ", "  test_a (test_x.make.<locals>.T.test_a) (i=1) ... skipped 'no net'", "  printed by the test"];
    assert.deepEqual(read([...twin, ...twin], ["Ran 2 tests in 0.1s", "", "OK (skipped=2)"]), { ran: 0, skipped: 2 });
    // A docstring may speak of setUpClass. It stands under the name of its test, or under that of a part.
    const told = ["test_a (test_x.A.test_a)", "Raised in setUpClass (issue-12) ... skipped 'later'", "test_b (test_x.A.test_b)", "setUpClass (issue-12) ... skipped 'later'"];
    const parts = ["test_c (test_x.A.test_c)", "setUpClass (issue-12) ... ", "  test_c (test_x.A.test_c) [first]", "setUpClass (issue-12) ... skipped 'no net'"];
    assert.deepEqual(read([...told, ...parts], ["Ran 3 tests in 0.1s", "", "OK (skipped=3)"]), { ran: 0, skipped: 3 });
    // Never more than the skips that unittest itself reports, so a run that breaks off early counts nothing.
    assert.deepEqual(read(["setUpClass (test_x.B) ... skipped 'no db'"], []), { ran: 0, skipped: 0 });
    // Only the run that is counted: a second one has its own classes.
    const second = ["Ran 3 tests in 0.1s", "", "OK (skipped=1)", "", "setUpClass (test_z.D) ... skipped 'no db'", "", "Ran 0 tests in 0.1s", "", "OK (skipped=1)"];
    assert.deepEqual(read(["test_a (test_x.A.test_a) ... skipped 'later'"], second), { ran: 2, skipped: 1 });
  });
});

describe("gate init + run", () => {
  it("inits a green node fixture and passes", () => {
    const dir = copyFixture("green-node");
    initGit(dir);
    const init = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    assert.equal(init.code, 0, init.stderr);
    git(dir, ["add", ".entropy/gate.json"]);
    git(dir, ["commit", "-m", "gate"]);
    const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.verdict, "PASS");
    assert.ok(report.checks[0].total >= 1);
  });

  it("fails a red repo with nothing changed, since there is no older failure to excuse it", () => {
    const dir = copyFixture("red-node");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "gate"]);
    const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(JSON.parse(run.stdout).verdict, "FAIL");
  });

  it("exits 2 when no gate.json exists", () => {
    const dir = copyFixture("no-gate");
    initGit(dir);
    const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.notEqual(run.code, 0);
  });

  it("exits 2 on zero tests, never 0", () => {
    const dir = copyFixture("zero-tests");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.equal(JSON.parse(run.stdout).reason, "no_units");
  });

  it("exits 2 when every test is skipped", () => {
    const dir = copyFixture("all-skipped");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
  });

  it("reads base-branch gate.json and ignores a weakened head config", () => {
    const dir = copyFixture("green-node");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    git(dir, ["add", ".entropy/gate.json"]);
    git(dir, ["commit", "-m", "gate"]);
    const weakened = {
      version: 1,
      min_count: 1,
      checks: [{ id: "nothing", kind: "command", argv: ["true"], parser: "exit-code" }],
    };
    writeFileSync(join(dir, ".entropy/gate.json"), JSON.stringify(weakened, null, 2));
    const run = runNode([
      join(REPO_ROOT, "scripts/gate.mjs"),
      "run",
      "--cwd",
      dir,
      "--base",
      "HEAD",
      "--json",
    ]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.checks.map((c) => c.id), ["test"]);
  });

  it("does not interpolate untrusted refs", () => {
    const dir = copyFixture("green-node");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    const run = runNode([
      join(REPO_ROOT, "scripts/gate.mjs"),
      "run",
      "--cwd",
      dir,
      "--base",
      "HEAD;touch pwned",
      "--json",
    ]);
    assert.equal(run.code, 2);
  });
});

describe("gate diff checks", () => {
  it("warns on hand-written >1k lines and ignores generated files", () => {
    const gen = copyFixture("generated-long");
    initGit(gen);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", gen]);
    git(gen, ["add", "-A"]);
    git(gen, ["commit", "-m", "gate"]);
    write(gen, "client.generated.ts", readFileSync(join(gen, "client.generated.ts"), "utf8") + "export const extra = 1;\n");
    const genRun = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", gen, "--json"]);
    assert.equal(genRun.code, 0, genRun.stdout + genRun.stderr);
    assert.ok(!JSON.parse(genRun.stdout).warnings.some((w) => w.code === "max-lines"));

    const hand = copyFixture("handwritten-long");
    initGit(hand);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", hand]);
    git(hand, ["add", "-A"]);
    git(hand, ["commit", "-m", "gate"]);
    write(hand, "big.ts", readFileSync(join(hand, "big.ts"), "utf8") + "export const extra = 1;\n");
    const handRun = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", hand, "--json"]);
    assert.equal(handRun.code, 0, handRun.stdout + handRun.stderr);
    const warnings = JSON.parse(handRun.stdout).warnings;
    assert.ok(warnings.some((w) => w.code === "max-lines" && w.path === "big.ts"));
  });

  it("fails on added secrets and suppressions", () => {
    const dir = copyFixture("secret-suppression");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "gate"]);
    write(
      dir,
      "app.ts",
      `const api_key = "${["q9Zt7", "Lm2Xr4"].join("")}";\n${["// @ts-", "ignore"].join("")}\n`,
    );
    const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    const findings = JSON.parse(run.stdout).findings;
    assert.ok(findings.some((f) => f.rule === "assigned-secret"));
    assert.ok(findings.some((f) => f.rule === "js-lint-off"));
  });
});

describe("gate timeout", () => {
  it("is an error on its own, and a failure when the base finished in time", () => {
    const dir = tmpDir("slow-");
    const config = { version: 1, min_count: 1, checks: [{ id: "slow", kind: "command", argv: ["node", "slow.mjs"], parser: "exit-code", timeout_ms: 1500 }] };
    write(dir, ".entropy/gate.json", JSON.stringify(config));
    write(dir, "slow.mjs", "process.exit(0);\n");
    initGit(dir);
    git(dir, ["branch", "-M", "main"]);
    git(dir, ["switch", "-c", "work"]);
    // The child inherits our pipes, so the gate would hang if it killed only the parent.
    write(dir, "slow.mjs", 'import { spawn } from "node:child_process";\nspawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });\nsetInterval(() => {}, 1000);\n');
    git(dir, ["commit", "-am", "hang"]);
    const against = (base) => {
      const run = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--base", base, "--json"]);
      return { code: run.code, reason: JSON.parse(run.stdout).reason };
    };
    assert.deepEqual(against("HEAD"), { code: 2, reason: "timeout" });
    assert.deepEqual(against("main"), { code: 1, reason: "timeout_fail" });
  });
});

describe("gate discovery languages", () => {
  it("picks tools from the repo's own configuration, never from the machine's PATH", () => {
    const bin = tmpDir("fake-bin-");
    for (const tool of ["ruff", "mypy", "pytest"]) {
      write(bin, tool, "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, tool), 0o755);
    }
    const before = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${before}`;
    try {
      const bare = discover(copyFixture("green-python")).checks.map((c) => c.id);
      assert.deepEqual(bare, ["unittest"]);

      const configured = copyFixture("green-python");
      write(configured, "pyproject.toml", "[tool.ruff]\n[tool.mypy]\n[tool.pytest.ini_options]\n");
      assert.deepEqual(discover(configured).checks.map((c) => c.id), ["pytest", "ruff", "mypy"]);

      const declared = copyFixture("green-python");
      write(declared, "requirements-dev.txt", "pytest==9.2.0\n");
      assert.deepEqual(discover(declared).checks.map((c) => c.id), ["pytest"]);
    } finally {
      process.env.PATH = before;
    }
  });

  it("discovers go vendor flag, gofmt, and rust checks", () => {
    const go = copyFixture("green-go");
    write(go, "vendor/modules.txt", "# vendor\n");
    const goCfg = discover(go);
    const test = goCfg.checks.find((c) => c.id === "go-test");
    assert.ok(test.argv.includes("-mod=vendor"));
    assert.ok(goCfg.checks.some((c) => c.id === "gofmt"));

    const rust = copyFixture("green-rust");
    const rustCfg = discover(rust);
    assert.deepEqual(rustCfg.checks.map((c) => c.id), ["cargo-test", "clippy", "rustfmt"]);
  });

  it("runs green python and go fixtures", () => {
    const py = copyFixture("green-python");
    initGit(py);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", py]);
    const pyRun = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", py, "--json"]);
    assert.equal(pyRun.code, 0, pyRun.stdout + pyRun.stderr);

    const go = copyFixture("green-go");
    initGit(go);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", go]);
    const goRun = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", go, "--json"]);
    assert.equal(goRun.code, 0, goRun.stdout + goRun.stderr);
  });

  it("runs a green rust fixture", () => {
    const rust = copyFixture("green-rust");
    initGit(rust);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", rust]);
    const rustRun = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", rust, "--json"]);
    assert.equal(rustRun.code, 0, rustRun.stdout + rustRun.stderr);
  });
});
