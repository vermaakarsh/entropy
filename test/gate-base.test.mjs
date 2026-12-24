import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { git, initGit, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const GATE = join(REPO_ROOT, "scripts/gate.mjs");
// Built at run time so this file never holds a scanner-visible value.
const KEY = ["AK", "IA", "Q7ZP4LMN8RTVW2XY"].join("");

const testFile = (names) =>
  `import { it } from "node:test";\nimport assert from "node:assert/strict";\n` +
  names
    .map(([name, ok, skip]) => `it${skip ? ".skip" : ""}(${JSON.stringify(name)}, () => assert.ok(${ok}));`)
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
  git(dir, ["commit", "-m", message]);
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

describe("old failures never hide new ones", () => {
  it("fails when case 1 is fixed and case 2 breaks", () => {
    const dir = repo({ "a.test.mjs": testFile([["case 1", false], ["case 2", true]]) });
    write(dir, "a.test.mjs", testFile([["case 1", true], ["case 2", false]]));
    commit(dir, "swap");
    const r = gate(dir);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.report.findings.some((f) => /case 2/.test(f.message)));
  });

  it("keeps a known failure visible without blocking an unrelated change", () => {
    const dir = repo({ "a.test.mjs": testFile([["case 1", false], ["case 2", true]]) });
    write(dir, "README.md", "docs\n");
    commit(dir, "docs");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.report.checks[0].status, "KNOWN_FAIL");
    assert.ok(r.report.known_failures.length >= 1);
    assert.match(runNode([GATE, "run", "--cwd", dir]).stdout, /known failure/);
  });

  it("says it cannot compare when a red tool's output has no names in it", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]), "check.sh": "echo broken; exit 1\n" });
    git(dir, ["switch", "main"]);
    write(
      dir,
      ".entropy/gate.json",
      JSON.stringify({ version: 1, min_count: 1, checks: [{ id: "c", kind: "command", argv: ["sh", "check.sh"], parser: "exit-code" }] }),
    );
    commit(dir, "gate");
    git(dir, ["switch", "-C", "work"]);
    write(dir, "x.txt", "x\n");
    commit(dir, "x");
    const r = gate(dir);
    assert.equal(r.code, 3, r.text);
    assert.equal(r.report.reason, "cannot_compare");
  });

  it("does not excuse a broken branch because the base copy lacks installed packages", () => {
    const dir = repo({
      ".gitignore": "node_modules/\n",
      "a.test.mjs": `import { it } from "node:test";\nimport "dep";\nit("a", () => {});\n`,
    });
    write(dir, "node_modules/dep/package.json", JSON.stringify({ name: "dep", main: "i.js" }));
    write(dir, "node_modules/dep/i.js", "");
    write(dir, "ok.txt", "1\n");
    commit(dir, "ok");
    assert.equal(gate(dir).code, 0);
    write(dir, "a.test.mjs", `import { it } from "node:test";\nimport "dep";\nit("a", () => { throw new Error("no"); });\n`);
    commit(dir, "break");
    const r = gate(dir);
    assert.equal(r.code, 1, r.text);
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

  it("allows a drop that a commit explains", () => {
    const dir = repo({ "a.test.mjs": testFile(six) });
    write(dir, "a.test.mjs", testFile(six.slice(0, 5)));
    commit(dir, "Drop t5\n\nTests-Removed: t5 covered a feature deleted in this change");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.ok(r.report.warnings.some((w) => w.code === "tests-dropped"));
  });
});

describe("a fix brings a test that failed before it", () => {
  const src = (value) => `export const value = () => ${value};\n`;
  const testing = (body) =>
    `import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { value } from "./v.mjs";\nit("old", () => assert.ok(true || value));\n${body}\n`;

  it("rejects a regression test that passes on the old code and accepts one that fails there", () => {
    for (const [body, code] of [
      ['it("fixes it", () => assert.ok(value));', 1],
      ['it("fixes it", () => assert.equal(value(), 2));', 0],
    ]) {
      const dir = repo({ "v.mjs": src(1), "a.test.mjs": testing("") });
      write(dir, "v.mjs", src(2));
      write(dir, "a.test.mjs", testing(body));
      commit(dir, "fix: return two");
      const r = gate(dir);
      assert.equal(r.code, code, r.text);
      assert.equal(r.report.findings.some((f) => f.rule === "vacuous-fix"), code === 1);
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
  });
});

describe("a model is optional and only advises", () => {
  it("never calls the advisor unless asked, and never lets it change the result", () => {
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

describe("init works from an empty project", () => {
  it("copies a runnable gate next to its config, with no machine paths in it", () => {
    const dir = repo({ "a.test.mjs": testFile([["a", true]]) });
    const run = runNode([join(dir, ".entropy/gate.mjs"), "run", "--json"], dir);
    assert.equal(run.code, 0, run.stdout + run.stderr);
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
