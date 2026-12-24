import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  detectPackageManager,
  discover,
  fingerprintFinding,
  parseExamined,
  safeRef,
  sanitizedEnv,
} from "../scripts/gate.mjs";
import { copyFixture, git, initGit, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

describe("gate helpers", () => {
  it("rejects unsafe refs", () => {
    assert.throws(() => safeRef("-evil"));
    assert.throws(() => safeRef("foo;rm"));
    assert.equal(safeRef("origin/main"), "origin/main");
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
    const parsed = parseExamined(
      "node-test-tap",
      { stdout: "# tests 0\n# skipped 0\n# todo 0\n", stderr: "" },
      "/tmp",
      {},
    );
    assert.equal(parsed.ineffective, true);
  });

  it("treats all-skipped node tests as ineffective", () => {
    const parsed = parseExamined(
      "node-test-tap",
      { stdout: "# tests 2\n# skipped 2\n# todo 0\n", stderr: "" },
      "/tmp",
      {},
    );
    assert.equal(parsed.ineffective, true);
  });

  it("strips nested node:test context from child env", () => {
    const env = sanitizedEnv({ NODE_TEST_CONTEXT: "child-v8", KEEP: "1" });
    assert.equal(env.NODE_TEST_CONTEXT, undefined);
    assert.equal(env.KEEP, "1");
  });

  it("fingerprints findings stably across line numbers", () => {
    const a = fingerprintFinding({ check: "tsc", path: "a.ts", code: "E1", message: "error on line 12" });
    const b = fingerprintFinding({ check: "tsc", path: "a.ts", code: "E1", message: "error on line 99" });
    assert.equal(a, b);
    const c = fingerprintFinding({
      check: "node-test",
      path: "",
      code: "exit-1",
      message: "location: '/tmp/fx-red-node-aaa/add.test.mjs:4:1'",
    });
    const d = fingerprintFinding({
      check: "node-test",
      path: "",
      code: "exit-1",
      message: "location: '/tmp/fx-red-node-bbb/add.test.mjs:4:1'",
    });
    assert.equal(c, d);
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
    assert.ok(report.checks[0].examined >= 1);
  });

  it("fails a red node fixture", () => {
    const dir = copyFixture("red-node");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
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
      timeouts: { default_ms: 1000 },
      languages: ["node"],
      checks: [],
      diff_checks: { secrets: false, suppressions: false, max_lines_warn: 1000 },
    };
    writeFileSync(join(dir, ".entropy/gate.json"), JSON.stringify(weakened, null, 2));
    const run = runNode([
      join(REPO_ROOT, "scripts/gate.mjs"),
      "run",
      "--cwd",
      dir,
      "--base",
      "HEAD",
      "--no-baseline-run",
      "--json",
    ]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const report = JSON.parse(run.stdout);
    assert.ok(report.checks.length >= 1);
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
    assert.equal(JSON.parse(genRun.stdout).warnings.length, 0);

    const hand = copyFixture("handwritten-long");
    initGit(hand);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", hand]);
    git(hand, ["add", "-A"]);
    git(hand, ["commit", "-m", "gate"]);
    write(hand, "big.ts", readFileSync(join(hand, "big.ts"), "utf8") + "export const extra = 1;\n");
    const handRun = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", hand, "--json"]);
    assert.equal(handRun.code, 0, handRun.stdout + handRun.stderr);
    const warnings = JSON.parse(handRun.stdout).warnings;
    assert.ok(warnings.some((w) => w.path === "big.ts"));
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
    assert.ok(findings.some((f) => f.check === "diff-secrets"));
    assert.ok(findings.some((f) => f.check === "diff-suppressions"));
  });
});

describe("gate timeout and fingerprint", () => {
  it("classifies unbaselined timeout as ERROR and baselined timeout as TIMEOUT_FAIL", () => {
    const dir = copyFixture("timeout");
    write(
      dir,
      ".entropy/gate.json",
      JSON.stringify(
        {
          version: 1,
          min_count: 1,
          timeouts: { default_ms: 400 },
          languages: ["node"],
          generated_allowlist: [],
          lockfile_allowlist: [],
          checks: [
            {
              id: "hang",
              kind: "test",
              argv: ["node", "hang.mjs"],
              parser: "always-one",
              timeout_ms: 400,
              required: true,
            },
          ],
          diff_checks: { secrets: false, suppressions: false, max_lines_warn: 1000 },
        },
        null,
        2,
      ),
    );
    initGit(dir);
    const bare = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(bare.code, 2, bare.stdout + bare.stderr);
    assert.equal(JSON.parse(bare.stdout).reason, "timeout");

    const baselinePath = join(dir, "baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({ findings: [], checks: { hang: { status: "PASS", examined: 1 } } }),
    );
    const timed = runNode([
      join(REPO_ROOT, "scripts/gate.mjs"),
      "run",
      "--cwd",
      dir,
      "--baseline",
      baselinePath,
      "--json",
    ]);
    assert.equal(timed.code, 1, timed.stdout + timed.stderr);
    assert.equal(JSON.parse(timed.stdout).verdict, "TIMEOUT_FAIL");
  });

  it("does not deadlock a legacy red repo when fingerprints match", () => {
    const dir = copyFixture("red-node");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "gate"]);
    const first = runNode([join(REPO_ROOT, "scripts/gate.mjs"), "run", "--cwd", dir, "--json"]);
    assert.equal(first.code, 1);
    const report = JSON.parse(first.stdout);
    const baselinePath = join(dir, "baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({
        findings: report.findings,
        checks: Object.fromEntries(report.checks.map((c) => [c.id, { status: c.status, examined: c.examined }])),
      }),
    );
    write(dir, "README.md", "docs only\n");
    const second = runNode([
      join(REPO_ROOT, "scripts/gate.mjs"),
      "run",
      "--cwd",
      dir,
      "--baseline",
      baselinePath,
      "--json",
    ]);
    assert.equal(second.code, 0, second.stdout + second.stderr);
  });

  it("returns BASE_RED when base fails and no fingerprint baseline is available", () => {
    const dir = copyFixture("red-node");
    initGit(dir);
    runNode([join(REPO_ROOT, "scripts/gate.mjs"), "init", "--cwd", dir]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "gate"]);
    const run = runNode([
      join(REPO_ROOT, "scripts/gate.mjs"),
      "run",
      "--cwd",
      dir,
      "--base",
      "HEAD",
      "--no-baseline-run",
      "--json",
    ]);
    assert.equal(run.code, 3, run.stdout + run.stderr);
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
    assert.ok(goCfg.languages.includes("go"));
    const test = goCfg.checks.find((c) => c.id === "go-test");
    assert.ok(test.argv.includes("-mod=vendor"));
    assert.ok(goCfg.checks.some((c) => c.id === "gofmt"));

    const rust = copyFixture("green-rust");
    const rustCfg = discover(rust);
    assert.ok(rustCfg.checks.some((c) => c.id === "clippy" && c.diff_scoped));
    assert.ok(rustCfg.checks.some((c) => c.id === "rustfmt" && c.baseline));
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
