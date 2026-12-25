import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
    assert.match(r.report.message, /reason/);
  });

  it("gives a repo with old failures a way on: skip each one, with a reason", () => {
    const dir = repo({ "a.test.mjs": testFile([["case 1", false], ["case 2", true]]) });
    const skipped = testFile([["case 1", false, true], ["case 2", true]]).replace("0, 1));", "0, 1)); // reason: fails since May, issue 12");
    write(dir, "a.test.mjs", skipped);
    commit(dir, "Set old failures aside");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.report.checks[0].skipped, 1);
    assert.ok(r.report.warnings.some((w) => w.code === "reasoned-exception"));
  });

  it("does not let that way on hide a test that was simply dropped", () => {
    const dir = repo({ "a.test.mjs": testFile([["case 1", false], ["case 2", true], ["case 3", true]]) });
    write(dir, "a.test.mjs", testFile([["case 1", false, true], ["case 2", true]]).replace("0, 1));", "0, 1)); // reason: fails since May"));
    commit(dir, "Set one aside, drop another");
    const r = gate(dir);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.report.findings.some((f) => f.rule === "tests-dropped"));
  });

  it("lets one marker set a whole group aside, but no test disappear beside it", () => {
    const group = (word, more = "") => `import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ndescribe${word}("old", () => {\n  it("a", () => assert.equal(0, 1));\n  it("b", () => {});\n});\nit("c", () => {});\n${more}`;
    const set = (text) => {
      const dir = repo({ "a.test.mjs": group("", 'it("d", () => {});\n') });
      write(dir, "a.test.mjs", text);
      commit(dir, "Set the group aside");
      return gate(dir);
    };
    const skip = group([".sk", "ip"].join("")).replace('("old", () => {', '("old", () => { // reason: fails since May, issue 12');
    const r = set(`${skip}it("d", () => {});\n`);
    assert.equal(r.code, 0, r.text);
    assert.match(r.report.warnings.find((w) => w.code === "tests-set-aside").message, /^2 /);
    assert.equal(set(skip).code, 1, "d is gone");
    assert.equal(set(`${skip}// it("d", () => {});\n`).code, 1, "d is commented out");
  });

  it("excuses only what the marks explain, however the other tests went away", () => {
    const skip = (text) => text.replace('it("old"', `it${[".sk", "ip"].join("")}("old"`).replace("0, 1));", "0, 1)); // reason: fails since May");
    const start = 'import { it } from "node:test";\nimport assert from "node:assert/strict";\nit("old", () => assert.equal(0, 1));\n';
    const rows = (list) => `${start}\nfor (const n of [\n${list.map((n) => `  ${n},\n`).join("")}]) it("row " + n, () => assert.ok(n));\n`;
    const all = { scripts: { test: "node --test" }, type: "module" };
    const table = (list) => {
      const dir = repo({ "a.test.mjs": rows([1, 2, 3, 4]) });
      write(dir, "a.test.mjs", skip(rows(list)));
      commit(dir, "Set the old failure aside");
      return gate(dir);
    };
    assert.equal(table([1, 2, 3, 4]).code, 0);
    const lost = table([1]);
    assert.equal(lost.code, 1, lost.text);
    assert.match(lost.report.findings.find((f) => f.rule === "tests-dropped").message, /3 .*other way/, "three rows went with the skip");

    // A mark that also shortens its test, or stands in a file that moved, explains that one test and no other.
    const long = (first, more = 'it("b", () => {});\n') => `import { it } from "node:test";\nimport assert from "node:assert/strict";\n${first}\n${more}it("c", () => {});\nit("d", () => {});\n`;
    const old = 'it("old", () => {\n  const n = 0;\n  assert.equal(n, 1);\n});';
    const short = (word) => `it.${word}("old"); // reason: fails since May`;
    const cut = (text, change = () => {}) => {
      const dir = repo({ "package.json": JSON.stringify(all), "a.test.mjs": long(old) });
      write(dir, "a.test.mjs", text);
      change(dir);
      commit(dir, "Set the old failure aside");
      return gate(dir);
    };
    for (const word of ["todo", ["sk", "ip"].join("")]) {
      const r = cut(long(short(word)));
      assert.equal(r.code, 0, r.text);
      assert.equal(cut(long(short(word), "")).code, 1, "b went with it");
    }
    const renamed = cut(long(old.replace("{", "{ // reason: fails since May").replace("it(", `it.${["sk", "ip"].join("")}(`)), (dir) => (write(dir, "test/keep.txt", ""), git(dir, ["mv", "a.test.mjs", "test/a.test.mjs"])));
    assert.equal(renamed.code, 0, renamed.text);

    const moved = repo({ "package.json": JSON.stringify(all), "a.test.mjs": start, "c.test.mjs": testFile([["c", true]]), "b.test.mjs": testFile([["b1", true], ["b2", true]]) });
    write(moved, "a.test.mjs", skip(start));
    git(moved, ["mv", "b.test.mjs", "b.mjs"]);
    commit(moved, "Set one aside, and rename a file so that nothing collects it");
    assert.equal(gate(moved).code, 1);
    // Before the commit as well: the files as they are now are what is judged.
    const loose = repo({ "a.test.mjs": rows([1, 2]) });
    write(loose, "a.test.mjs", skip(rows([1, 2])));
    assert.equal(gate(loose).code, 0);
    write(loose, "a.test.mjs", skip(rows([1])));
    assert.equal(gate(loose).code, 1);
  });

  it("knows a red base from a copy that lacks something, whatever a test prints", () => {
    const old = (skip, log) => `import { describe, it } from "node:test";\nimport { readFileSync } from "node:fs";\ndescribe("old", ${skip ? "{ skip: true }, () => { // reason: the file was never committed" : "() => {"}\n  it("reads", () => readFileSync("never-committed.txt"));\n  it("too", () => {});\n});\nit("b", () => ${log ? 'console.log("ENOENT: no such file or directory, open \'/tmp/cache/" + Math.random().toString(36) + "\'")' : "{}"});\n`;
    for (const log of [true, false]) {
      const dir = repo({ "a.test.mjs": old(false, log) });
      write(dir, "notes.txt", "x\n");
      commit(dir, "notes");
      const r = gate(dir);
      assert.equal(r.code, 3, r.text);
      write(dir, "a.test.mjs", old(true, log));
      commit(dir, "Set the group aside");
      const aside = gate(dir);
      assert.equal(aside.code, 0, aside.text);
    }
    // An ordinary fault may say "cannot read" or "cannot find" as well, and need not look the same on the branch.
    for (const error of ["Cannot read properties of undefined (reading 'x')", "Cannot find name 'cart'"]) {
      const fails = (message) => `import { it } from "node:test";\nit("old", () => { throw new TypeError(${JSON.stringify(message)}); });\nit("b", () => {});\n`;
      const dir = repo({ "a.test.mjs": fails(error) });
      write(dir, "a.test.mjs", fails("something else"));
      commit(dir, "Get further");
      assert.equal(gate(dir).code, 3, error);
    }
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

  it("does not excuse a broken branch because the base copy lacks something", () => {
    const dir = repo({ ".gitignore": "data.txt\n", "a.test.mjs": `import { it } from "node:test";\nimport { readFileSync } from "node:fs";\nit("a", () => { readFileSync("data.txt"); });\n` });
    write(dir, "data.txt", "1\n");
    write(dir, "ok.txt", "1\n");
    commit(dir, "ok");
    assert.equal(gate(dir).code, 0, "the checkout is green, and only that decides");
    write(dir, "a.test.mjs", `import { it } from "node:test";\nit("a", () => { throw new Error("no"); });\n`);
    commit(dir, "break");
    const r = gate(dir);
    assert.equal(r.code, 1, "the copy lacks data.txt, so nothing shows that this failure is an old one");
    assert.match(r.report.warnings.find((w) => w.code === "base-not-measured").message, /lacks/);
    // The same when the runner itself is missing there, as with packages that setup does not install.
    const bare = repo({ ".gitignore": "run.mjs\n", "a.test.mjs": testFile([["a", true]]) });
    write(bare, "run.mjs", 'import "./a.test.mjs";\n');
    const config = JSON.parse(readFileSync(join(bare, ".entropy/gate.json"), "utf8"));
    config.checks[0].argv = ["node", "--test", "--test-reporter=tap", "run.mjs"];
    write(bare, ".entropy/gate.json", JSON.stringify(config));
    commit(bare, "own runner");
    git(bare, ["branch", "-f", "main"]);
    write(bare, "a.test.mjs", testFile([["a", false]]));
    commit(bare, "break");
    assert.equal(gate(bare).code, 1);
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
    assert.ok(r.report.warnings.some((w) => w.code === "fix-proof-unclear"));
  });
  it("does not blame the fix when the tests load code from somewhere else", () => {
    // Stands in for an editable install, PYTHONPATH or any other road back to the checkout.
    const elsewhere = tmpDir("live-");
    write(elsewhere, "v.mjs", v(2));
    const test2 = (body) => `import { it } from "node:test";\nimport assert from "node:assert/strict";\nconst { v } = await import(${JSON.stringify(join(elsewhere, "v.mjs"))});\nit("old", () => assert.ok(v));\n${body}\n`;
    const r = fixed({ "a.test.mjs": test2("") }, { "a.test.mjs": test2('it("two", () => assert.equal(v, 2));') });
    assert.equal(r.code, 0, r.text);
    assert.ok(r.report.warnings.some((w) => w.code === "fix-proof-unclear"));
  });
  it("takes a type checker's failure on the old code as proof", () => {
    // Stands in for tsc: a test that is wrong only in its types passes when run.
    const types = 'import { readFileSync } from "node:fs";\nif (readFileSync("a.test.mjs", "utf8").includes("two") && !readFileSync("v.mjs", "utf8").includes("2")) throw new Error("TS2345");\n';
    const dir = repo({ "v.mjs": v(1), "a.test.mjs": test(""), "types.mjs": types });
    const config = JSON.parse(readFileSync(join(dir, ".entropy/gate.json"), "utf8"));
    config.checks.push({ id: "types", kind: "command", argv: ["node", "types.mjs"], parser: "exit-code" });
    write(dir, ".entropy/gate.json", JSON.stringify(config));
    commit(dir, "Check types");
    git(dir, ["branch", "-f", "main"]);
    write(dir, "v.mjs", v(2));
    write(dir, "a.test.mjs", test('it("two", () => assert.ok(v));'));
    commit(dir, "fix: accept two");
    const r = gate(dir);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.report.warnings.some((w) => w.code === "fix-proof-unclear"), false);
    write(dir, "a.test.mjs", test('it("other", () => assert.ok(v));'));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "--amend", "-m", "fix: accept two"]);
    assert.equal(gate(dir).code, 1, "no check fails on the old code");
  });
  /** `check.mjs` is a second check beside the tests; it lands on main first. */
  const withCheck = (files, more = {}) => {
    const dir = repo({ "v.mjs": v(1), "a.test.mjs": test(""), ...files });
    const config = JSON.parse(readFileSync(join(dir, ".entropy/gate.json"), "utf8"));
    config.checks.push({ id: "second", kind: "command", argv: ["node", "check.mjs"], parser: "exit-code" });
    write(dir, ".entropy/gate.json", JSON.stringify({ ...config, ...more }));
    commit(dir, "Add a second check");
    git(dir, ["branch", "-f", "main"]);
    return dir;
  };
  const vacuous = test('it("two", () => assert.ok(v));');
  // Stands in for a linter: red while v.mjs holds a leftover, whatever the tests say.
  const lint = 'import { readFileSync } from "node:fs";\nif (readFileSync("v.mjs", "utf8").includes("leftover")) throw new Error("v.mjs: unused");\n';
  it("does not take a check that was red without the new tests for proof", () => {
    const dir = withCheck({ "check.mjs": lint });
    write(dir, "v.mjs", `${v(1)}// leftover\n`);
    commit(dir, "Leave something behind");
    write(dir, "v.mjs", v(2));
    write(dir, "a.test.mjs", vacuous);
    commit(dir, "fix: v is two");
    const r = gate(dir);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.report.findings.some((f) => f.rule === "vacuous-fix"));
    // The same in one commit, on a base that was red already.
    const red = withCheck({ "check.mjs": lint, "v.mjs": `${v(1)}// leftover\n` });
    write(red, "v.mjs", v(2));
    write(red, "a.test.mjs", vacuous);
    commit(red, "fix: v is two");
    assert.equal(gate(red).code, 1);
    // Still red at the fix, and cleaned up later. The linter works in the copy, so nothing is unclear.
    const later = withCheck({ "check.mjs": lint });
    write(later, "v.mjs", `${v(1)}// leftover\n`);
    commit(later, "Leave something behind");
    write(later, "v.mjs", `${v(2)}// leftover\n`);
    write(later, "a.test.mjs", vacuous);
    commit(later, "fix: v is two");
    write(later, "v.mjs", v(2));
    commit(later, "Clean up");
    const l = gate(later);
    assert.equal(l.code, 1, l.text);
    // Red before, and it names the new test: nobody can tell which complaint is which.
    const both = `${lint.replace("throw new Error(", "process.exitCode = 1, console.log(")}if (readFileSync("a.test.mjs", "utf8").includes("two") && !readFileSync("v.mjs", "utf8").includes("2")) throw new Error("a.test.mjs: TS2345");\n`;
    const mixed = withCheck({ "check.mjs": both, "v.mjs": `${v(1)}// leftover\n` });
    write(mixed, "v.mjs", v(2));
    write(mixed, "a.test.mjs", vacuous);
    commit(mixed, "fix: v is two");
    const m = gate(mixed);
    assert.equal(m.code, 0, m.text);
    assert.match(m.report.warnings.find((w) => w.code === "fix-proof-unclear").message, /second was red/);
  });
  it("does not call a fix vacuous while a check cannot run in the copy", () => {
    // Stands in for a type checker that needs generated types, which git ignores.
    const types = 'import { readFileSync } from "node:fs";\nreadFileSync("generated.txt");\nif (readFileSync("a.test.mjs", "utf8").includes("two") && !readFileSync("v.mjs", "utf8").includes("2")) throw new Error("TS2345");\n';
    const change = (more) => {
      const dir = withCheck({ "check.mjs": types, ".gitignore": "generated.txt\n" }, more);
      write(dir, "generated.txt", "types\n");
      write(dir, "v.mjs", v(2));
      write(dir, "a.test.mjs", vacuous);
      commit(dir, "fix: accept two");
      return gate(dir);
    };
    const bare = change({});
    assert.equal(bare.code, 0, bare.text);
    assert.match(bare.report.warnings.find((w) => w.code === "fix-proof-unclear").message, /second .*setup/);
    const made = change({ setup: ["node", "-e", 'require("fs").writeFileSync("generated.txt", "types")'] });
    assert.equal(made.code, 0, made.text);
    assert.ok(!made.report.warnings.some((w) => w.code === "fix-proof-unclear"), made.text);
  });
  it("says so when a changed file may be a test under a name it does not know", () => {
    const r = fixed({}, { "check_test_cart.mjs": "export {};\n" });
    assert.match(r.report.warnings.find((w) => w.code === "fix-without-test").message, /check_test_cart\.mjs/);
  });
  it("only warns when the changed tests are not shown to have run", () => {
    const other = fixed({}, { "web/w.test.mjs": test('it("two", () => assert.equal(v, 2));') });
    assert.equal(other.code, 0, other.text);
    assert.ok(other.report.warnings.some((w) => w.code === "fix-proof-unclear"));
    const typo = fixed({}, { "v.mjs": `// the value\n${v(1)}`, "a.test.mjs": `// the test\n${test("")}` });
    assert.equal(typo.code, 0, typo.text);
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
