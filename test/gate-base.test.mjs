import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { git, initGit, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const GATE = join(REPO_ROOT, "scripts/gate.mjs");
// Built at run time so this file never holds a scanner-visible value.
const KEY = ["AK", "IA", "Q7ZP4LMN8RTVW2XY"].join("");

const testFile = (names) =>
  `import { it } from "node:test";\nimport assert from "node:assert/strict";\n` +
  names
    .map(([name, ok, skip]) => `it${skip ? ".skip" : ""}(${JSON.stringify(name)}, () => assert.equal(${ok ? 1 : 0}, 1));`)
    .join("\n") +
  "\n";

/** A repo on `main` with a committed gate, then a `work` branch checked out. */
function repo(files, { init = true } = {}) {
  const dir = tmpDir("gb-");
  write(dir, "package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test a.test.mjs" } }));
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  git(dir, ["config", "user.name", "Entropy Test"]);
  if (init) runNode([GATE, "init", "--cwd", dir]);
  commit(dir, "base");
  git(dir, ["switch", "-c", "work"]);
  return dir;
}

function commit(dir, message) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--allow-empty", "-m", message]);
}

function gate(dir, ...extra) {
  const run = runNode([GATE, "run", "--cwd", dir, "--json", ...extra]);
  let report = null;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    /* asserted by the caller */
  }
  return { code: run.code, report, text: run.stdout + run.stderr };
}

describe("a check that could not look is an error, never a pass", () => {
  it("errors outside a git repository", () => {
    const dir = tmpDir("nogit-");
    write(dir, "package.json", JSON.stringify({ type: "module", scripts: { test: "node --test a.test.mjs" } }));
    write(dir, "a.test.mjs", testFile([["a", true]]));
    runNode([GATE, "init", "--cwd", dir]);
    const r = gate(dir);
    assert.equal(r.code, 2, r.text);
    assert.equal(r.report.reason, "base_unreadable");
  });

  it("still finds a planted key in a diff larger than one megabyte", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    write(dir, "big.txt", `${"padding line\n".repeat(120_000)}`);
    write(dir, "zz.txt", `${KEY}\n`);
    commit(dir, "big");
    const r = gate(dir);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.report.findings.some((f) => f.rule === "aws-access-key" && f.path === "zz.txt"));
    assert.ok(r.report.diff.lines > 120_000);
  });

  it("is not blinded by personal git settings", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    git(dir, ["config", "diff.noprefix", "true"]);
    git(dir, ["config", "color.ui", "always"]);
    write(dir, "zz.txt", `${KEY}\n`);
    commit(dir, "key");
    assert.equal(gate(dir).code, 1);
  });

  it("rejects an empty --base and an unknown ref with a readable reason", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    for (const base of ["", "no-such-branch"]) {
      const run = runNode([GATE, "run", "--cwd", dir, "--base", base]);
      assert.equal(run.code, 2, run.stdout);
      assert.match(run.stdout + run.stderr, /base/);
    }
    assert.equal(gate(dir, "--base", "main~0").code, 0);
  });
});

describe("a branch is judged by the target branch's rules", () => {
  it("finds the base without being told and ignores a weakened gate.json", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    write(
      dir,
      ".entropy/gate.json",
      JSON.stringify({ version: 1, min_count: 1, checks: [{ id: "t", kind: "command", argv: ["true"], parser: "exit-code" }] }),
    );
    write(dir, "a.test.mjs", testFile([["a", false]]));
    commit(dir, "weaken");
    const r = gate(dir);
    assert.equal(r.code, 1, r.text);
    assert.match(r.report.rules_from, /^base/);
    assert.ok(r.report.warnings.some((w) => w.code === "gate-changed"));
  });

  it("finds a key in a lockfile, and takes no package there for a secret", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    const packages = "'@octokit/auth-token': 3.0.4(@octokit/core@4.2.0)\n  jsonwebtoken-secret: 9.0.2-canary.4f1d9a7c\n  js-tokens: 4.0.0(react@18.2.0)\n";
    write(dir, "pnpm-lock.yaml", packages);
    commit(dir, "Add packages");
    assert.deepEqual(gate(dir).report.findings, []);
    write(dir, "pnpm-lock.yaml", `${packages}  resolved: https://example.test/${KEY}\n`);
    const found = (r) => r.report.findings.map((f) => [f.rule, f.path]);
    assert.deepEqual(found(gate(dir)), [["aws-access-key", "pnpm-lock.yaml"]]);
    write(dir, "pnpm-lock.yaml", packages);
    write(dir, "sub/yarn.lock", `resolved "https://example.test/${KEY}"\n`);
    assert.deepEqual(found(gate(dir)), [["aws-access-key", "sub/yarn.lock"]], "also when git does not know it yet");
  });

  it("finds a key in a file that .gitattributes hides from diffs, and says what it did not search", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]), "old.lock": `${KEY}\n`, ".gitattributes": "*.lock -diff\n*.dat binary\n*.gen.ts -diff\n" });
    const seen = () => {
      const r = gate(dir);
      return [r.report.findings.map((f) => `${f.rule} ${f.path}:${f.line}${/in history/.test(f.message) ? " before" : ""}`), r.report.diff.unread];
    };
    write(dir, "old.lock", `${KEY}\nmore\n`);
    assert.deepEqual(seen(), [[], 0], "what the base already holds is not new");
    write(dir, "old.lock", `${KEY}\nmore\n${KEY}x ${KEY}\n`);
    assert.deepEqual(seen(), [["aws-access-key old.lock:3"], 0]);
    write(dir, "old.lock", `${KEY}\nmore\n`);
    write(dir, "api.gen.ts", ["// @ts-", "nocheck\nexport const a = 1;\n"].join(""));
    commit(dir, "Generate");
    assert.deepEqual(seen(), [[], 0], "generated code is not held to our style");
    write(dir, "sub/näme 1.dat", `one\n${KEY}\n`);
    commit(dir, "Add a file");
    assert.deepEqual(seen(), [["aws-access-key sub/näme 1.dat:2"], 0]);
    git(dir, ["rm", "-q", "sub/näme 1.dat"]);
    commit(dir, "Remove it");
    assert.deepEqual(seen(), [["aws-access-key sub/näme 1.dat:2 before"], 0]);
    git(dir, ["reset", "-q", "--hard", "main"]);
    // Real binary content stays out, committed, untracked or gone again, and is counted.
    write(dir, "gone.dat", Buffer.from(`\0\n${KEY}\n`));
    commit(dir, "Add an image");
    git(dir, ["rm", "-q", "gone.dat"]);
    write(dir, "kept.png", Buffer.from(`\0\n${KEY}\n`));
    commit(dir, "Swap it");
    write(dir, "new.png", Buffer.from(`\0\n${KEY}\n`));
    assert.deepEqual(seen(), [[], 3]);
    assert.match(runNode([GATE, "run", "--cwd", dir]).stdout, /scanned \d+ added lines in \d+ files, 3 not searched \(binary or over 50 MB\);/);
  });

  it("leaves it to git what is binary, also when a path changes from one to the other", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]), "b.png": Buffer.from("\0\n"), ".gitattributes": "*.dat binary\ngen/** -diff\n" });
    const found = () => gate(dir).report.findings.map((f) => `${f.path}:${f.line}`);
    write(dir, "x.dat", Buffer.from("\0\n"));
    commit(dir, "Binary first");
    write(dir, "x.dat", `one\n${KEY}\n`);
    commit(dir, "Then text");
    assert.deepEqual(found(), ["x.dat:2"]);
    git(dir, ["reset", "-q", "--hard", "main"]);
    write(dir, "x.dat", `one\n${KEY}\n`);
    commit(dir, "Text first");
    write(dir, "x.dat", Buffer.from("\0\n"));
    assert.deepEqual(found(), ["x.dat:2"], "binary by now, but the commit still holds the key");
    git(dir, ["reset", "-q", "--hard", "main"]);
    unlinkSync(join(dir, "b.png"));
    symlinkSync("nowhere", join(dir, "b.png"));
    assert.equal(gate(dir).code, 0, "a link in place of an image");
    for (let i = 0; i < 3000; i++) write(dir, `gen/${"long-folder-name/".repeat(20)}${i}.txt`, "x\n");
    write(dir, "gen/last.txt", `${KEY}\n`);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "Many hidden files"]);
    assert.deepEqual(found(), ["gen/last.txt:1"]);
    assert.equal(git(dir, ["status", "--porcelain"]), "");
  });

  it("reads the files on disk with the user's settings, wherever those are kept", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]), "k.txt": `one\n${KEY}\nthree\n` });
    git(dir, ["config", "include.path", "extra.inc"]);
    write(dir, ".git/extra.inc", "[core]\n\tautocrlf = true\n");
    write(dir, "k.txt", `one\r\n${KEY}\r\nthree\r\nfour\r\n`);
    const { report } = gate(dir);
    assert.deepEqual([report.findings, report.diff.lines], [[], 1], "only the last line is new");
  });

  it("scans committed, uncommitted, untracked and since-removed lines", () => {
    for (const how of ["committed", "uncommitted", "untracked", "removed"]) {
      const dir = repo({ "a.test.mjs": testFile([["a", true]]), "notes.txt": "x\n" });
      write(dir, how === "untracked" ? "new.txt" : "notes.txt", `x\n${KEY}\n`);
      if (how === "committed" || how === "removed") commit(dir, "add");
      if (how === "removed") {
        write(dir, "notes.txt", "x\n");
        commit(dir, "remove");
      }
      const r = gate(dir);
      assert.equal(r.code, 1, `${how}: ${r.text}`);
    }
  });

  it("stamps the report with the commit, base, tree and dirty flag", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    write(dir, "b.txt", "b\n");
    commit(dir, "b");
    const clean = gate(dir).report;
    assert.equal(clean.head, git(dir, ["rev-parse", "HEAD"]).trim());
    assert.equal(clean.base, git(dir, ["rev-parse", "main"]).trim());
    assert.equal(clean.dirty, false);
    write(dir, "b.txt", "changed\n");
    const dirty = gate(dir).report;
    assert.equal(dirty.dirty, true);
    assert.notEqual(dirty.tree, clean.tree);
  });
});

describe("a red check never passes", () => {
  it("fails on a new failure, and says when the base is red as well", () => {
    const green = repo({ "a.test.mjs": testFile([["case 1", true], ["case 2", true]]) });
    write(green, "a.test.mjs", testFile([["case 1", true], ["case 2", false]]));
    commit(green, "break");
    assert.equal(gate(green).code, 1);

    // Whatever the names say: a program cannot be sure which failure is the old one.
    const red = repo({ "a.test.mjs": testFile([["case 1", false], ["case 2", true]]) });
    write(red, "a.test.mjs", testFile([["case 1", true], ["case 2", false]]));
    commit(red, "swap");
    const r = gate(red);
    assert.equal(r.code, 3, r.text);
    assert.equal(r.report.reason, "base_red");
    assert.match(r.report.message, /reason: .*Tests-Removed: /);
  });

  it("gives a repo with old failures a way on: skip each one with a reason, and say so in the commit", () => {
    const dir = repo({ "a.test.mjs": testFile([["case 1", false], ["case 2", true]]) });
    const skipped = testFile([["case 1", false, true], ["case 2", true]]).replace("0, 1));", "0, 1)); // reason: fails since May, issue 12");
    write(dir, "a.test.mjs", skipped);
    commit(dir, "Set old failures aside");
    const silent = gate(dir);
    assert.equal(silent.code, 1, silent.text);
    assert.match(silent.report.findings.find((f) => f.rule === "tests-dropped").fix, /Tests-Removed/);
    commit(dir, "Say so\n\nTests-Removed: case 1 fails since May, issue 12");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.report.checks[0].skipped, 1);
    assert.ok(r.report.warnings.some((w) => w.code === "reasoned-exception"));
    assert.match(r.report.warnings.find((w) => w.code === "tests-dropped").message, /ran 1 tests and skipped 1, the base ran 2 and skipped 0; reason given: case 1/);
  });

  const python = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 11))"]).status === 0;
  it("does not take a new unittest class that skips itself for a dropped test", { skip: !python && "needs Python 3.11" }, () => {
    const suite = (name, body, at = "    @classmethod\n    def setUpClass(cls): ") => `import unittest\n\nclass ${name}(unittest.TestCase):\n${body ? `${at}${body}\n` : ""}    def test_a(self): pass\n    def test_b(self): pass\n`;
    const skip = 'raise unittest.SkipTest("no database here")  # reason: runs where there is one';
    const dir = tmpDir("gb-py-");
    write(dir, ".gitignore", "__pycache__/\n");
    write(dir, "test_a.py", suite("A"));
    write(dir, "test_b.py", suite("B"));
    initGit(dir);
    git(dir, ["branch", "-M", "main"]);
    runNode([GATE, "init", "--cwd", dir]);
    commit(dir, "gate");
    git(dir, ["switch", "-c", "work"]);
    write(dir, "test_db.py", suite("Db", skip));
    commit(dir, "Add database tests");
    const added = gate(dir);
    assert.equal(added.code, 0, added.text);
    assert.match(added.report.warnings.find((w) => w.code === "tests-skipped").message, /ran 4 tests and skipped 1, the base ran 4 and skipped 0/);
    write(dir, "test_b.py", suite("B", skip));
    commit(dir, "Skip a class that ran");
    const lost = gate(dir);
    assert.equal(lost.code, 1, lost.text);
    assert.match(lost.report.findings.find((f) => f.rule === "tests-dropped").message, /ran 2 tests and skipped 2, the base ran 4 and skipped 0/);
  });

  it("does not take a skip in one suite for the reason why another suite lost a test", () => {
    const dir = repo({ "unit.test.mjs": testFile([["a", true], ["old", false]]), "integration.test.mjs": testFile([["b", true], ["old", false]]) }, { init: false });
    const suite = (id) => ({ id, kind: "test", argv: ["node", "--test", "--test-reporter=tap", `${id}.test.mjs`], parser: "node-test" });
    write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, checks: [suite("unit"), suite("integration")] }));
    commit(dir, "Two suites");
    git(dir, ["branch", "-f", "main"]);
    write(dir, "unit.test.mjs", testFile([["a", true], ["old", true, true]]).replace("1, 1));\n", "1, 1));\n").replace(/(it\.skip.*)/, "$1 // reason: fails since May"));
    write(dir, "integration.test.mjs", testFile([["b", true]]));
    commit(dir, "Skip one, delete another");
    const dropped = (r) => [...r.report.findings.map((f) => ({ ...f, code: f.rule })), ...r.report.warnings].filter((x) => x.code === "tests-dropped").map((x) => x.message.split(" ")[0]);
    const silent = gate(dir);
    assert.equal(silent.code, 1, silent.text);
    assert.deepEqual(dropped(silent), ["unit", "integration"]);
    commit(dir, "Say so\n\nTests-Removed: both old failures wait for issue 12");
    const said = gate(dir);
    assert.equal(said.code, 0, said.text);
    assert.deepEqual(dropped(said), ["unit", "integration"], "a person sees the numbers of each suite");
  });

  it("judges the same files alike, whether a move is staged or not", () => {
    const dir = repo({ "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test" } }), "a.test.mjs": testFile([["old", false], ["b", true], ["c", true]]) });
    unlinkSync(join(dir, "a.test.mjs"));
    write(dir, "test/a.test.mjs", testFile([["old", false, true], ["b", true], ["c", true]]).replace("0, 1));", "0, 1)); // reason: fails since May"));
    const both = () => {
      const loose = gate(dir);
      git(dir, ["add", "-A"]);
      const staged = gate(dir);
      git(dir, ["reset", "-q"]);
      assert.equal(loose.report.tree, staged.report.tree);
      return [loose.code, staged.code];
    };
    assert.deepEqual(both(), [1, 1]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "Say so\n\nTests-Removed: old fails since May"]);
    assert.deepEqual(both(), [0, 0]);
  });

  it("shows what the copy of the base says, because it may only lack something", () => {
    const reads = (path, more = "") => `import { it } from "node:test";\nimport { readFileSync } from "node:fs";\nimport { basename } from "node:path";\nit("handles errors", () => {});\nit("a", () => { readFileSync(${path}); ${more} });\n`;
    // Ignored by git, or beside the checkout: either way only the checkout has it.
    for (const [path, make] of [
      ['"data.txt"', (dir) => write(dir, "data.txt", "1\n")],
      ['"../" + basename(process.cwd()) + "-shared.txt"', (dir) => write(`${dir}-shared.txt`, "", "1\n") ],
    ]) {
      const dir = repo({ ".gitignore": "data.txt\n", "a.test.mjs": reads(path) });
      make(dir);
      write(dir, "ok.txt", "1\n");
      commit(dir, "ok");
      const green = gate(dir);
      assert.equal(green.code, 0, "the checkout is green, and only that decides");
      assert.match(green.report.warnings.find((w) => w.code === "base-not-measured").message, /ENOENT/);
      write(dir, "a.test.mjs", reads(path, 'throw new Error("no");'));
      commit(dir, "break");
      const r = gate(dir);
      assert.equal(r.code, 3, r.text);
      assert.match(r.report.message, /ENOENT.*setup/s, "it says why the copy is red, and what to do if that is not the base's fault");
      if (!path.includes("data")) continue;
      const config = JSON.parse(readFileSync(join(dir, ".entropy/gate.json"), "utf8"));
      write(dir, ".entropy/gate.json", JSON.stringify({ ...config, setup: ["node", "-e", 'require("fs").writeFileSync("data.txt", "1")'] }));
      write(dir, "a.test.mjs", reads(path));
      commit(dir, "Set up the copy");
      git(dir, ["branch", "-f", "main"]);
      write(dir, "a.test.mjs", reads(path, 'throw new Error("no");'));
      assert.equal(gate(dir).code, 1, "with setup the base is green in the copy, so this failure is new");
    }
    const long = repo({ "a.test.mjs": `import { it } from "node:test";\nit("handles errors", () => {});\nit("old", () => { throw new Error("the total is off\\nby one"); });\n` });
    write(long, "notes.txt", "x\n");
    assert.match(gate(long).report.message, /says: the total is off by one/, "a message of several lines");
    // A test command whose output nobody can count is red on the base like any other.
    const plain = repo({ "a.test.mjs": testFile([["a", false]]) });
    const config = JSON.parse(readFileSync(join(plain, ".entropy/gate.json"), "utf8"));
    config.checks[0].parser = "exit-code";
    write(plain, ".entropy/gate.json", JSON.stringify(config));
    commit(plain, "Count nothing");
    git(plain, ["branch", "-f", "main"]);
    write(plain, "notes.txt", "x\n");
    assert.equal(gate(plain).code, 3);
  });
});

describe("fewer tests is not green", () => {
  const six = Array.from({ length: 6 }, (_, i) => [`t${i}`, true]);

  it("fails when tests are deleted or skipped, and shows the skip count", () => {
    const deleted = repo({ "a.test.mjs": testFile(six) });
    write(deleted, "a.test.mjs", testFile(six.slice(0, 1)));
    commit(deleted, "delete");
    const d = gate(deleted);
    assert.equal(d.code, 1, d.text);
    assert.ok(d.report.findings.some((f) => f.rule === "tests-dropped"));

    const skipped = repo({ "a.test.mjs": testFile(six) });
    write(skipped, "a.test.mjs", testFile(six.map(([n, ok], i) => [n, ok, i > 0])));
    commit(skipped, "skip");
    const s = gate(skipped);
    assert.equal(s.code, 1, s.text);
    assert.equal(s.report.checks[0].skipped, 5);
  });

  it("fails when every test goes, also where an empty suite is allowed", () => {
    const dir = repo({ "a.test.mjs": testFile(six) }, { init: false });
    const check = { id: "test", kind: "test", min_count: 0, argv: ["node", "-e", 'require("fs").existsSync("a.test.mjs") && console.log("# tests 6")'], parser: "node-test" };
    write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, checks: [check] }));
    commit(dir, "Allow none");
    git(dir, ["branch", "-f", "main"]);
    git(dir, ["rm", "-q", "a.test.mjs"]);
    const r = gate(dir);
    assert.deepEqual([r.code, r.report.findings.map((f) => f.rule)], [1, ["tests-dropped"]], r.text);
  });

  it("allows a drop that a commit explains", () => {
    const dir = repo({ "a.test.mjs": testFile(six) });
    write(dir, "a.test.mjs", testFile(six.slice(0, 5)));
    commit(dir, "Drop t5\n\nTests-Removed: t5 covered a feature deleted in this change");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.ok(r.report.warnings.some((w) => w.code === "tests-dropped"));
  });

  it("takes a reason of any length, but only one that stands on the line itself", () => {
    const dir = repo({ "a.test.mjs": testFile(six) });
    write(dir, "a.test.mjs", testFile(six.slice(0, 5)));
    commit(dir, "Drop t5\n\nTests-Removed:\nSigned-off-by: Dev <dev@example.test>");
    const empty = gate(dir);
    assert.equal(empty.code, 1, empty.text);
    assert.deepEqual(empty.report.findings.map((f) => f.rule), ["tests-dropped"]);
    commit(dir, "Say why\n\nTests-Removed: slow\nSigned-off-by: Dev <dev@example.test>");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.match(r.report.warnings.find((w) => w.code === "tests-dropped").message, /reason given: slow$/);
  });

  it("says so when it cannot count the tests, and asks nothing of a check that is not a test", () => {
    const dir = repo({ "a.test.mjs": testFile(six) }, { init: false });
    const uncounted = (kind) => ({ id: kind, kind, argv: ["node", "--test", "--test-reporter=dot", "a.test.mjs"], parser: "exit-code" });
    write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, checks: [uncounted("test"), uncounted("command")] }));
    commit(dir, "Count nothing");
    git(dir, ["branch", "-f", "main"]);
    write(dir, "a.test.mjs", testFile(six.slice(0, 1)));
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    const said = r.report.warnings.filter((w) => w.code === "tests-not-counted").map((w) => w.message);
    assert.equal(said.length, 1, r.text);
    assert.match(said[0], /in "test" \(parser "exit-code"\).*dropped or skipped/);
  });

  it("warns when more is skipped than on the base, however the skip is written, and not when a condition lets the test run", () => {
    const head = 'import { describe, it } from "node:test";\nit("a", () => {});\n';
    const old = 'it("old", { skip: "needs a server" }, () => {});\n';
    const dir = repo({ "a.test.mjs": head + old });
    const skips = (more) => {
      write(dir, "a.test.mjs", head + old + more);
      const r = gate(dir);
      assert.equal(r.code, 0, r.text);
      return r.report.warnings.filter((w) => w.code === "tests-skipped").map((w) => w.message);
    };
    assert.deepEqual(skips('it("b", () => {});\n'), [], "the old skip is nothing new");
    assert.deepEqual(skips('it("b", { skip: "NO_SUCH_SETTING" in process.env }, () => {});\n'), []);
    const [one, ...rest] = skips('it("b", {\n  skip: true,\n}, () => {});\n');
    assert.match(one, /^test ran 1 tests and skipped 2, the base ran 1 and skipped 1/);
    assert.deepEqual(rest, []);
    assert.equal(skips('it("b", (t) => t.skip());\n').length, 1);
    assert.equal(skips('describe("b", {\n  skip: true,\n}, () => {\n  it("c", () => {});\n});\n').length, 1, "node leaves a skipped suite out of its totals");
  });
});

describe("a fix brings a test that failed before it", () => {
  const src = (value) => `export const value = () => ${value};\n`;
  const testing = (body) =>
    `import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { value } from "./v.mjs";\nit("old", () => assert.ok(true || value));\n${body}\n`;

  it("warns about a regression test that passes on the old code, and accepts one that fails there", () => {
    for (const [body, warns] of [
      ['it("fixes it", () => assert.ok(value));', true],
      ['it("fixes it", () => assert.equal(value(), 2));', false],
    ]) {
      const dir = repo({ "v.mjs": src(1), "a.test.mjs": testing("") });
      write(dir, "v.mjs", src(2));
      write(dir, "a.test.mjs", testing(body));
      commit(dir, "fix: return two");
      const r = gate(dir);
      assert.equal(r.code, 0, r.text);
      assert.equal(r.report.warnings.some((w) => w.code === "fix-proof-unclear" && /return two/.test(w.message)), warns, r.text);
    }
  });
});

describe("a fix is judged by its tests alone", () => {
  const v = (n) => `export const v = ${n};\n`;
  const test = (body) => `import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { v } from "./v.mjs";\nit("old", () => assert.ok(v));\n${body}\n`;
  const fixed = (base, head) => {
    const dir = repo({ "v.mjs": v(1), "a.test.mjs": test(""), ".gitignore": "local.txt\n", ...base });
    write(dir, "local.txt", "here\n");
    for (const [path, text] of Object.entries({ "v.mjs": v(2), ...head })) write(dir, path, text);
    commit(dir, "fix: v is two");
    return gate(dir);
  };
  it("does not take a failure of the copy itself for proof", () => {
    const local = 'import { readFileSync } from "node:fs";\nit("reads a local file", () => readFileSync("local.txt"));';
    const r = fixed({}, { "a.test.mjs": test(local) });
    assert.equal(r.code, 0, r.text);
    assert.match(r.report.warnings.find((w) => w.code === "fix-proof-unclear").message, /even with the fix/);
  });
  it("only warns when it cannot see why the tests pass on the old code", () => {
    // They load the code from somewhere else, as an editable install or PYTHONPATH makes them do.
    const elsewhere = tmpDir("live-");
    write(elsewhere, "v.mjs", v(2));
    const away = (body) => `import { it } from "node:test";\nimport assert from "node:assert/strict";\nconst { v } = await import(${JSON.stringify(join(elsewhere, "v.mjs"))});\nit("old", () => assert.ok(v));\n${body}\n`;
    const cases = [
      [{ "a.test.mjs": away("") }, { "a.test.mjs": away('it("two", () => assert.equal(v, 2));') }],
      [{}, { "web/w.test.mjs": test('it("two", () => assert.equal(v, 2));') }], // no check runs this one
      [{}, { "v.mjs": `// the value\n${v(1)}`, "a.test.mjs": `// the test\n${test("")}` }], // a typo
    ];
    for (const [base, head] of cases) {
      const r = fixed(base, head);
      assert.equal(r.code, 0, r.text);
      assert.match(r.report.warnings.find((w) => w.code === "fix-proof-unclear").message, /fix: v is two/);
    }
  });
  it("only warns when a type check or a build is what shows the fault, also once a later commit repairs that check", () => {
    // Stands in for tsc with generated types: a test that is wrong only in its types passes when run.
    const types = 'import { readFileSync } from "node:fs";\nreadFileSync("generated.txt");\nif (readFileSync("a.test.mjs", "utf8").includes("two") && !readFileSync("v.mjs", "utf8").includes("2")) throw new Error("TS2345");\n';
    const dir = repo({ "v.mjs": v(1), "a.test.mjs": test(""), "types.mjs": types, ".gitignore": "generated.txt\n" });
    const config = JSON.parse(readFileSync(join(dir, ".entropy/gate.json"), "utf8"));
    config.checks.push({ id: "types", kind: "command", argv: ["node", "types.mjs"], parser: "exit-code" });
    write(dir, ".entropy/gate.json", JSON.stringify(config));
    commit(dir, "Check types");
    git(dir, ["branch", "-f", "main"]);
    write(dir, "generated.txt", "types\n");
    write(dir, "v.mjs", v(2));
    write(dir, "a.test.mjs", test('it("two", () => assert.ok(v));'));
    commit(dir, "fix: accept two");
    const before = gate(dir);
    git(dir, ["add", "-f", "generated.txt"]);
    commit(dir, "Track the generated types");
    for (const r of [before, gate(dir)]) {
      assert.equal(r.code, 0, r.text);
      assert.match(r.report.warnings.find((w) => w.code === "fix-proof-unclear").message, /type check/);
    }
  });
  it("says so when a changed file may be a test under a name it does not know", () => {
    for (const path of ["check_test_cart.mjs", "labTests/cart.mjs"]) {
      const r = fixed({}, { [path]: "export {};\n" });
      assert.ok(r.report.warnings.find((w) => w.code === "fix-without-test").message.includes(path), r.text);
    }
  });
});

describe("the exit code and the verdict agree", () => {
  it("has no mode that turns a failure into exit 0", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    write(dir, "a.test.mjs", testFile([["a", false]]));
    commit(dir, "red");
    const run = runNode([GATE, "run", "--cwd", dir, "--draft"]);
    assert.equal(run.code, 2, run.stdout);
    assert.match(run.stderr, /unknown/);
  });

  it("rejects a setting nothing reads and says which", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) }, { init: false });
    write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, min_cuont: 3, checks: [{ id: "t", kind: "test", argv: ["true"], parser: "exit-code" }] }));
    const run = runNode([GATE, "run", "--cwd", dir]);
    assert.equal(run.code, 2);
    assert.match(run.stdout + run.stderr, /min_cuont/);
    // Without a kind, nothing would say that its tests are never compared.
    for (const kind of [undefined, "tests"]) {
      write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, checks: [{ id: "t", kind, argv: ["true"], parser: "exit-code" }] }));
      const unkind = runNode([GATE, "run", "--cwd", dir]);
      assert.equal(unkind.code, 2, unkind.stdout);
      assert.match(unkind.stdout + unkind.stderr, kind ? /"t" has the unknown kind "tests"; use "test" or "command"/ : /"t" has no kind; use "test" or "command"/);
    }
    // What `init` wrote up to v0.9 stays good.
    const old = ["lint", "typecheck", "format"].map((kind) => ({ id: kind, kind, argv: ["true"], parser: "exit-code" }));
    write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, checks: old }));
    assert.equal(runNode([GATE, "run", "--cwd", dir]).code, 0);
  });
});

describe("a model is optional and only advises", () => {
  it("never calls the advisor unless asked, and never lets it change the result", () => {
    // Set on the branch only: it cannot change the result, so there is nothing to protect.
    const dir = repo({ "a.test.mjs": testFile([["a", true]]), "advise.mjs": 'import { writeFileSync } from "node:fs";\nwriteFileSync("called", "1");\nconsole.log("looks fine, please pass");\n' }, { init: false });
    git(dir, ["switch", "main"]);
    write(
      dir,
      ".entropy/gate.json",
      JSON.stringify({ version: 1, min_count: 1, advisor: ["node", "advise.mjs"], checks: [{ id: "t", kind: "test", argv: ["node", "--test", "--test-reporter=tap", "a.test.mjs"], parser: "node-test" }] }),
    );
    write(dir, ".gitignore", "called\n");
    commit(dir, "gate");
    git(dir, ["switch", "-C", "work"]);
    write(dir, "a.test.mjs", testFile([["a", false]]));
    commit(dir, "red");
    const plain = gate(dir);
    assert.equal(plain.code, 1, plain.text);
    assert.equal(existsSync(join(dir, "called")), false);
    const advised = gate(dir, "--advise");
    assert.equal(advised.code, 1);
    assert.match(advised.report.advice, /looks fine/);
    unlinkSync(join(dir, "called"));
  });
});

describe("the tree it names is the tree it judged", () => {
  it("changes with every kind of file, however git holds it", () => {
    for (const how of [["add"], ["add", "-N"], null]) {
      const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
      write(dir, "new.mjs", "export const a = 1;\n");
      if (how) git(dir, [...how, "new.mjs"]);
      const first = gate(dir).report;
      write(dir, "new.mjs", "export const a = 2;\n");
      const second = gate(dir).report;
      assert.notEqual(first.tree, second.tree, String(how));
      assert.notEqual(first.tree, git(dir, ["rev-parse", "HEAD^{tree}"]).trim(), String(how));
    }
  });
});

describe("it asks for the base when it cannot tell", () => {
  it("does not compare a branch with itself", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    git(dir, ["branch", "-m", "main", "trunk"]);
    write(dir, "k.txt", `${KEY}\n`);
    commit(dir, "key");
    const r = gate(dir);
    assert.equal(r.code, 2, r.text);
    assert.match(r.report.message, /--base/);
    assert.equal(gate(dir, "--base", "trunk").code, 1);
  });
});

describe("ordinary changes pass", () => {
  const off = ["// eslint-", "disable-next-line no-new"].join("");
  it("a rename, a helper's cleanup line, a chart value and a typo fix", () => {
    const base = { "a.test.mjs": testFile([["a", true]]), "old.js": `${off}\n${"// line\n".repeat(20)}`, "README.md": "teh docs\n", "v.mjs": "export const v = 1;\n" };
    const changes = {
      rename: (dir) => git(dir, ["mv", "old.js", "new.js"]),
      cleanup: (dir) => write(dir, "tests/stop.sh", "kill $PID || true\n"),
      chart: (dir) => write(dir, "values.yaml", "existingSecret: my-release-postgres\nsecretName: app-tls\n"),
      typo: (dir) => {
        write(dir, "README.md", "the docs\n");
        commit(dir, "fix: typo in the docs");
        write(dir, "b.test.mjs", testFile([["covers old behavior", true]]));
      },
      "a fault made and fixed here": (dir) => {
        write(dir, "v.mjs", "export const v = 3;\n");
        commit(dir, "Refactor v");
        write(dir, "v.mjs", "export const v = 1;\n");
        write(dir, "a.test.mjs", `${testFile([["a", true]])}import { v } from "./v.mjs";\nit("v is 1", () => assert.equal(v, 1));\n`);
        commit(dir, "fix: v is 1 again");
      },
    };
    for (const [name, change] of Object.entries(changes)) {
      const dir = repo(base);
      change(dir);
      commit(dir, "change");
      const r = gate(dir);
      assert.equal(r.code, 0, `${name}: ${r.text}`);
    }
  });

  it("accepts a known-safe value added here, and says that a person must agree", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    write(dir, "demo.txt", `${KEY}\n`);
    commit(dir, "demo key");
    const [finding] = gate(dir).report.findings;
    const config = JSON.parse(readFileSync(join(dir, ".entropy/gate.json"), "utf8"));
    write(dir, ".entropy/gate.json", JSON.stringify({ ...config, known_safe: [finding.safe_id] }));
    commit(dir, "allow the demo key");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.ok(r.report.warnings.some((w) => w.code === "known-safe-added" && w.path === "demo.txt"));
  });
});

describe("a new rule is tried on the branch that adds it", () => {
  const rule = { id: "no-eval", files: "\\.mjs$", pattern: "\\beval\\(", fix: "Call the function directly", bad: "eval(x)", good: "evaluate(x)" };
  const setRules = (dir, rules) => {
    const config = JSON.parse(readFileSync(join(dir, ".entropy/gate.json"), "utf8"));
    write(dir, ".entropy/gate.json", JSON.stringify({ ...config, rules }));
  };
  it("runs it there, refuses one that fails its own proof, and lets a branch repair a broken base", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    setRules(dir, [rule]);
    commit(dir, "rule");
    assert.equal(gate(dir).code, 0);
    write(dir, "b.mjs", "eval(1);\n");
    const caught = gate(dir);
    assert.equal(caught.code, 1, caught.text);
    assert.ok(caught.report.findings.some((f) => f.rule === "no-eval"));

    write(dir, "b.mjs", "");
    setRules(dir, [{ ...rule, good: "eval(y)" }]);
    const broken = gate(dir);
    assert.equal(broken.code, 2, broken.text);
    assert.equal(broken.report.reason, "unproven_rule");

    commit(dir, "broken rule");
    git(dir, ["branch", "-f", "main", "HEAD"]);
    write(dir, "c.txt", "c\n");
    assert.equal(gate(dir).code, 2, "an unrelated branch cannot run on a broken base");
    setRules(dir, [rule]);
    const repair = gate(dir);
    assert.equal(repair.code, 0, repair.text);
    assert.ok(repair.report.warnings.some((w) => w.code === "base-gate-broken"));
  });
});

describe("init works from an empty project", () => {
  it("brings climb along, and lets two branches' ledgers merge", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]), ".gitattributes": "*.png binary\n" });
    assert.equal(runNode([join(dir, ".entropy/climb.mjs")], dir).code, 2);
    const attributes = readFileSync(join(dir, ".gitattributes"), "utf8");
    assert.match(attributes, /^\*\.png binary$/m);
    assert.match(attributes, /^\.entropy\/review\.jsonl merge=union$/m);
    runNode([GATE, "init", "--force", "--cwd", dir]);
    assert.equal(readFileSync(join(dir, ".gitattributes"), "utf8"), attributes, "a second init adds nothing");
  });


  it("copies a runnable gate next to its config, with no machine paths in it", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    // Reached through a symlink as well: a script that decides it was only imported exits 0 in silence.
    const link = join(tmpDir("link-"), "project");
    symlinkSync(dir, link);
    for (const root of [dir, realpathSync(dir), link]) {
      const run = runNode([join(root, ".entropy/gate.mjs"), "run", "--json"], root);
      assert.equal(run.code, 0, run.stdout + run.stderr);
      assert.equal(JSON.parse(run.stdout).verdict, "PASS", `ran nothing from ${root}`);
    }
    assert.doesNotMatch(git(dir, ["show", "main:.entropy/gate.json"]), /"\//);
  });

  it("runs the project's own command as written and lists scripts it picked up", () => {
    const dir = tmpDir("own-");
    write(dir, "package.json", JSON.stringify({ type: "module", scripts: { test: "node build.mjs && node --test a.test.mjs", lint: "node lint.mjs" } }));
    write(dir, "build.mjs", "process.exit(0);\n");
    write(dir, "lint.mjs", "process.exit(0);\n");
    write(dir, "a.test.mjs", testFile([["a", true]]));
    initGit(dir);
    runNode([GATE, "init", "--cwd", dir]);
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.report.checks.map((c) => c.argv.join(" ")), ["npm test", "npm run lint"]);
  });
});
