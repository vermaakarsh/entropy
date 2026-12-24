import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { beyond, detectPackageManager, discover, parseOutput, resolveBase } from "../scripts/gate.mjs";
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

  it("matches old failures by exact name and by count", () => {
    assert.deepEqual(beyond(["case 2"], ["case 1"]), ["case 2"]);
    assert.deepEqual(beyond(["a.py: E1", "a.py: E1"], ["a.py: E1"]), ["a.py: E1"]);
    assert.deepEqual(beyond(["case 1"], ["case 1", "case 2"]), []);
  });

  it("reads names, totals and skips from each tool's own output", () => {
    const read = (parser, stdout) => parseOutput({ parser }, { stdout, stderr: "" }, REPO_ROOT);
    const spec = read("node-test", "✖ case 2 (1.5ms)\nℹ tests 3\nℹ skipped 1\nℹ todo 0\n");
    assert.deepEqual([spec.total, spec.skipped, spec.names], [3, 1, ["case 2"]]);
    const spec2 = read("node-test", "✖ x (1ms)\n✖ failing tests:\n\ntest at a.test.mjs:3:1\n✖ x (1ms)\n\ntest at b.test.mjs:9:1\n✖ x (1ms)\nℹ tests 2\n");
    assert.deepEqual(spec2.names, ["a.test.mjs: x", "b.test.mjs: x"]);
    const two = read("node-test", "# tests 3\n# skipped 0\n# tests 1\n# skipped 1\n");
    assert.deepEqual([two.total, two.skipped], [4, 1], "every workspace counts");
    const jest = read("node-test", "  ● cart › empty\nTests:       1 failed, 2 skipped, 3 passed, 6 total\n");
    assert.deepEqual([jest.total, jest.skipped, jest.names], [6, 2, ["cart › empty"]]);
    const vitest = read("node-test", " FAIL  src/a.test.ts > cart > empty\n      Tests  1 failed | 4 passed | 1 skipped (6)\n");
    assert.deepEqual([vitest.total, vitest.skipped, vitest.names], [6, 1, ["src/a.test.ts > cart > empty"]]);
    const spaced = read("pytest", "FAILED t.py::f[one two-3] - assert 0\nFAILED t.py::f[one three four-3] - assert 0\n2 failed in 0.1s\n");
    assert.deepEqual(spaced.names, ["t.py::f[one two-3]", "t.py::f[one three four-3]"]);
    const crates = read("cargo-test", "     Running unittests src/lib.rs (target/debug/deps/aa-0f1e2d)\nrunning 1 test\ntest tests::works ... FAILED\n     Running unittests src/lib.rs (target/debug/deps/bb-9c8b7a)\nrunning 1 test\ntest tests::works ... FAILED\n");
    assert.deepEqual(crates.names, ["aa: tests::works", "bb: tests::works"]);
    const short = read("node-test", "not ok 1 - a\n# tests 5\n# fail 3\n");
    assert.equal(short.names, null, "three failures and one name cannot be compared one by one");
    const nested = read("node-test", "# Subtest: outer\n    # Subtest: inner\n    not ok 1 - inner\nnot ok 1 - outer\n# tests 1\n");
    assert.deepEqual(nested.names, ["outer > inner", "outer"]);
    const py = read("pytest", "FAILED tests/test_a.py::test_x - assert 1 == 2\n1 failed, 4 passed, 2 skipped in 0.1s\n");
    assert.deepEqual([py.total, py.skipped, py.names], [7, 2, ["tests/test_a.py::test_x"]]);
    const rs = read("cargo-test", "running 3 tests\ntest a::b ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 1 ignored; 0 measured\n");
    assert.deepEqual([rs.total, rs.skipped, rs.names], [3, 1, ["a::b"]]);
    const go = read("go-test-json", '{"Action":"fail","Package":"p","Test":"T"}\n{"Action":"skip","Package":"p","Test":"U"}\n');
    assert.deepEqual([go.total, go.skipped, go.names], [2, 1, ["p T"]]);
    const mypy = read("file-count", "src/a.py:12: error: Bad type\nsrc/b.py:3:4: E501 Too long\n");
    assert.deepEqual(mypy.names, ["src/a.py: error: Bad type", "src/b.py: E501 Too long"]);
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
      'const api_key = "supersecretvalue";\n// @ts-ignore\nexport const n: any = 1;\n',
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
