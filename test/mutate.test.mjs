import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { codeOnly, plan } from "../scripts/mutate.mjs";
import { git, initGit, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const GATE = join(REPO_ROOT, "scripts/gate.mjs");

/** A repo whose `main` has a gate, and a `work` branch that adds `src` with `tests`. */
function repo(src, tests, { config } = {}) {
  const dir = tmpDir("mu-");
  write(dir, "package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }));
  write(dir, "old.test.js", 'import { it } from "node:test";\nit("old", () => {});\n');
  initGit(dir);
  git(dir, ["branch", "-M", "main"]);
  runNode([GATE, "init", "--cwd", dir]);
  if (config) write(dir, ".entropy/gate.json", JSON.stringify(config));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "gate"]);
  git(dir, ["switch", "-c", "work"]);
  write(dir, "src/age.js", src);
  if (tests) write(dir, "age.test.js", `import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { adult } from "./src/age.js";\n${tests}\n`);
  return dir;
}

function mutate(dir, ...args) {
  const run = runNode([GATE, "mutate", "--cwd", dir, "--json", ...args]);
  let report = null;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    /* asserted by the caller */
  }
  return { code: run.code, report, text: run.stdout + run.stderr };
}

const SRC = "export function adult(age) {\n  return age >= 18;\n}\n";
const row = (path, text, line = 1) => ({ path, line, text });

describe("mutate plants bugs that tests should notice", () => {
  it("names the bug that no test notices, and is silent once a test does", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    const weak = mutate(dir);
    assert.equal(weak.code, 0, weak.text);
    assert.deepEqual(weak.report.missed.map((m) => [m.path, m.line, m.from, m.to]), [["src/age.js", 2, ">=", ">"]]);
    write(dir, "age.test.js", 'import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { adult } from "./src/age.js";\nit("adult", () => { assert.equal(adult(18), true); assert.equal(adult(17), false); });\n');
    const strong = mutate(dir);
    assert.equal(strong.code, 0, strong.text);
    assert.deepEqual([strong.report.missed.length, strong.report.noticed], [0, 1], strong.text);
  });

  it("works on a private copy, with changes that are not committed, and leaves nothing behind", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    const before = git(dir, ["status", "--porcelain"]);
    // A folder of its own, since other tests make copies at the same time.
    const temporary = tmpDir("mu-tmp-");
    const run = spawnSync(process.execPath, [GATE, "mutate", "--cwd", dir, "--json"], { encoding: "utf8", env: { ...process.env, TMPDIR: temporary } });
    assert.equal(JSON.parse(run.stdout).planted, 1, run.stdout + run.stderr);
    assert.equal(readFileSync(join(dir, "src/age.js"), "utf8"), SRC);
    assert.equal(git(dir, ["status", "--porcelain"]), before);
    assert.deepEqual(readdirSync(temporary), []);
    assert.ok(!existsSync(join(dir, ".git/index.lock")));
  });

  it("runs the command after --, and stops when that is red without any bug", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(18), true));');
    const only = mutate(dir, "--", "node", "--test", "old.test.js");
    assert.deepEqual([only.report.unloaded, only.report.planted], [["src/age.js"], 0], "the named command never reads it");
    const red = mutate(dir, "--", "node", "-e", "process.exit(1)");
    assert.deepEqual([red.code, red.report.reason], [2, "tests_red"], red.text);
    const gone = mutate(dir, "--", "no-such-tool-here");
    assert.deepEqual([gone.code, gone.report.reason], [2, "tool_missing"], gone.text);
  });

  it("takes an endless loop for noticed, and does not wait for it", () => {
    const dir = repo("export function adult(on, left) {\n  while (on && left.length) left.pop();\n  return left.length;\n}\n", 'it("empties", () => assert.equal(adult(true, [1, 2]), 0));');
    const started = Date.now();
    const r = mutate(dir);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual([r.report.noticed, r.report.missed], [1, []], r.text);
    assert.ok(Date.now() - started < 60_000);
  });

  it("never writes through a link that leads out of the copy", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    const outside = join(tmpDir("mu-out-"), "age.js");
    writeFileSync(outside, SRC);
    // The test tells whether the file it was given ever changed.
    write(dir, "age.test.js", `import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { appendFileSync, readFileSync } from "node:fs";\nit("reads it", () => appendFileSync(${JSON.stringify(`${outside}.log`)}, readFileSync(${JSON.stringify(outside)}, "utf8")));\n`);
    unlinkSync(join(dir, "src/age.js"));
    symlinkSync(outside, join(dir, "src/age.js"));
    mkdirSync(join(dir, "far"));
    symlinkSync(dirname(outside), join(dir, "far/lib"));
    write(dir, "src/own.js", SRC); // Something to try, so that the tests run at all.
    const r = mutate(dir);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual([r.report.planted, r.report.skipped.map((s) => s.path), r.report.unloaded], [0, ["src/age.js"], ["src/own.js"]], r.text);
    assert.equal(readFileSync(`${outside}.log`, "utf8").replaceAll(SRC, ""), "", "it was written to");
    assert.equal(readFileSync(outside, "utf8"), SRC);
  });

  it("reads a file with Windows line endings", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    write(dir, ".gitattributes", "* -text\n");
    write(dir, "src/age.js", SRC.replaceAll("\n", "\r\n"));
    const r = mutate(dir);
    assert.deepEqual(r.report.missed?.map((m) => [m.line, m.now]), [[2, "return age > 18;"]], r.text);
  });

  it("counts a bug that keeps the code from building as neither noticed nor missed", () => {
    const dir = repo(SRC, null);
    write(dir, "src/age.tsx", "export function adult(a?: number, b?: number): boolean {\n  const same = a === b;\n  return same;\n}\n");
    unlinkSync(join(dir, "src/age.js"));
    // Only this runner's own words tell that a TypeScript file did not load.
    write(dir, "run.mjs", 'import { readFileSync } from "node:fs";\nif (/a === b[^\\]]*$/.test(readFileSync("src/age.tsx", "utf8"))) process.exit(0);\nconsole.error("src/age.tsx(2,3): error TS2322: no");\nprocess.exit(1);\n');
    const r = mutate(dir, "--", "node", "run.mjs");
    assert.deepEqual([r.report.planted, r.report.unclear, r.report.noticed], [1, 1, 0], r.text);
    assert.deepEqual(planted("a.ts", "  const v = a ?? b ?? c;"), [], "with || beside ?? it does not parse");
    assert.deepEqual(planted("a.ts", "  const v = (a && b) ?? c;"), ["  const v = (a && b) || c;"]);
  });

  it("calls nothing noticed where nobody can tell a broken build from a failed test", () => {
    const dir = repo(SRC, null);
    write(dir, "src/age.tsx", "export function adult(a?: number, b?: number): boolean {\n  const same = a === b;\n  return same;\n}\n");
    unlinkSync(join(dir, "src/age.js"));
    const runner = (words) => write(dir, "run.mjs", `import { readFileSync } from "node:fs";\nconsole.log(${JSON.stringify(words)});\nprocess.exit(/a === b[^\\]]*$/.test(readFileSync("src/age.tsx", "utf8")) ? 0 : 1);\n`);
    // One runner never says why it is red. The other always speaks of syntax errors, also when all is well.
    for (const words of ["red", "how we handle a SyntaxError"]) {
      runner(words);
      const r = mutate(dir, "--", "node", "run.mjs");
      assert.deepEqual([r.report.planted, r.report.unclear, r.report.noticed], [1, 1, 0], r.text);
    }
  });

  it("believes a test that fails with a SyntaxError of its own, but not one that did not compile", () => {
    const dir = repo('export function adult(text) {\n  if (text === "") throw new SyntaxError("empty");\n  return text;\n}\n', 'it("reads", () => { assert.equal(adult("x"), "x"); assert.throws(() => adult(""), SyntaxError); });');
    assert.deepEqual([mutate(dir).report.noticed, mutate(dir).report.unclear], [1, 0]);
    // The types are wrong, though the file parses. A runner that checks types says so.
    write(dir, "src/age.ts", "export function limit(a: number) {\n  return a >= 18;\n}\n");
    unlinkSync(join(dir, "src/age.js"));
    write(dir, "run.mjs", 'import { readFileSync } from "node:fs";\nif (/a >= 18[^\\]]*$/.test(readFileSync("src/age.ts", "utf8"))) process.exit(0);\nconsole.error("src/age.ts(2,3): error TS2322: no");\nprocess.exit(1);\n');
    const typed = mutate(dir, "--", "node", "run.mjs");
    assert.deepEqual([typed.report.planted, typed.report.unclear], [1, 1], typed.text);
  });

  it("takes a command whose tests it cannot count", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    const r = mutate(dir, "--", "node", "-e", 'import("./src/age.js").then((m) => process.exit(m.adult(18) ? 0 : 1))');
    assert.deepEqual([r.code, r.report.noticed, r.report.missed], [0, 1, []], r.text);
  });

  it("says why it leaves a file alone, and when there is nothing to run", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    write(dir, "src/min.js", `const a = ${"b >= c && ".repeat(400)}d;\n`);
    const r = mutate(dir);
    assert.deepEqual(r.report.skipped.map((s) => s.path), ["src/min.js"], r.text);
    assert.equal(r.report.planted, 1);
    const none = repo(SRC, null, { config: { version: 1, checks: [{ id: "lint", kind: "command", argv: ["true"], parser: "exit-code" }] } });
    assert.equal(mutate(none).report.reason, "no_tests");
  });

  it("stops when the copy does not hold the same line", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    write(dir, ".gitattributes", "*.js ident\n");
    write(dir, "src/age.js", SRC.replace("18;", "18; // $Id$"));
    assert.equal(mutate(dir).report.reason, "copy_differs");
  });

  it("says when results cannot be trusted, since the tests end red without a bug", () => {
    const dir = repo(SRC, 'import { appendFileSync, existsSync, readFileSync } from "node:fs";\nit("adult", () => { appendFileSync("runs.txt", "x"); assert.ok(readFileSync("runs.txt").length < 3); assert.equal(adult(30), true); });');
    const r = mutate(dir);
    assert.deepEqual([r.code, r.report.reason], [2, "tests_unstable"], r.text);
  });

  it("has nothing to do for docs, and says so for a language it does not know", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "x"]);
    git(dir, ["branch", "-f", "main"]);
    write(dir, "NOTES.md", "if (a >= b) return;\n");
    const docs = mutate(dir);
    assert.deepEqual([docs.code, docs.report.planted], [0, 0], docs.text);
    write(dir, "src/a.rb", "x >= 1\n");
    const ruby = mutate(dir);
    assert.deepEqual([ruby.code, ruby.report.reason], [2, "language_unknown"], ruby.text);
  });

  it("keeps to the limits it is given, spread over the change, and says what it left out", () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(i < 25 ? "a.js" : "b.js", "if (a >= b) run();", (i % 25) + 1));
    const text = { "a.js": rows.slice(0, 25).map((r) => r.text).join("\n"), "b.js": rows.slice(25).map((r) => r.text).join("\n") };
    const { bugs, left } = plan(rows, (p) => text[p], 10);
    assert.equal(bugs.length, 10);
    assert.equal(left, 40);
    assert.equal(new Set(bugs.map((b) => b.path)).size, 2);
  });

  it("stops at the time limit, says how much it left out, and refuses a limit of nothing", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    const late = mutate(dir, "--minutes", "0.0001");
    assert.deepEqual([late.code, late.report.planted, late.report.left], [0, 0, 1], late.text);
    for (const [name, value] of [["--max", "0"], ["--minutes", "0"], ["--max", "-1"], ["--max", "many"]]) assert.equal(mutate(dir, name, value).code, 2, `${name} ${value}`);
    const run = runNode([GATE, "run", "--cwd", dir, "--", "npm", "test"]);
    assert.match(run.stderr, /only mutate takes a command/);
  });

  it("prints what it changed, what it left out, and the version it looked at", () => {
    const dir = repo(SRC, 'it("adult", () => assert.equal(adult(30), true));');
    const { code, stdout } = runNode([GATE, "mutate", "--cwd", dir]);
    assert.equal(code, 0);
    assert.match(stdout, /NOT NOTICED src\/age\.js:2 {2}>= became >\n.*return age >= 18;\n.*return age > 18;/);
    assert.match(stdout, /mutate: 0 of 1 bugs noticed, in \d+s head=\w{12} tree=\w{12}/);
  });
});

const planted = (path, text) => plan([row(path, text)], () => text, 20).bugs.map((b) => b.tries[0].text);

describe("each language gets its own slips", () => {
  const slips = {
    "a.ts": [
      ["  const n = size ?? 10;", "  const n = size || 10;"],
      ["  await save(user);", "  save(user);"],
      ["  return [...rows].sort(byAge);", "  return rows.sort(byAge);"],
      ["  prices.sort((a, b) => a - b);", "  prices.sort();"],
      ["  if (a === b) go();", "  if (a !== b) go();"],
      ["  save(\"a, b\", user);", "  "],
      ["  const ok = \"x\" && y;", "  const ok = \"x\" || y;"],
    ],
    "a.py": [
      ["    if limit is not None:", "    if limit:"],
      ["    mid = (lo + hi) // 2", "    mid = (lo + hi) / 2"],
      ["    for i in range(len(rows)):", "    for i in range(len(rows) - 1):"],
      ["        raise ValueError(\"too, long\")", "        pass"],
      ["    if a and b:", "    if a or b:"],
      ["    save(user)", "    pass"],
    ],
    "a.go": [
      ["\t\treturn nil, err", "\t\treturn nil, nil"],
      ["\tv, ok := ages[name]", "\tv, ok := ages[name], true"],
      ["\tif v, ok := ages[name]; !ok {", "\tif v, ok := ages[name], true; !ok {"],
      ["\tb := slices.Clone(a)", "\tb := a"],
      ["\tif a <= b {", "\tif a < b {"],
    ],
    "a.rs": [
      ["    for i in 1..=n {", "    for i in 1..n {"],
      ["    let left = a.saturating_sub(b);", "    let left = a.wrapping_sub(b);"],
      ["    let small = u8::try_from(x)?;", "    let small = x as u8;"],
      ["    store(&x)?;", "    let _ = store(&x);"],
    ],
  };
  for (const [path, list] of Object.entries(slips)) {
    it(`${path}: ${list.length} of them`, () => {
      for (const [was, now] of list) assert.deepEqual(planted(path, was), [now]);
    });
  }

  it("does not take half a statement for a whole one", () => {
    const at = (path, lines, line) => plan([row(path, lines[line - 1], line)], () => lines.join("\n"), 20).bugs;
    assert.deepEqual(at("a.js", ["const x =", "  load(a);"], 2), []);
    assert.deepEqual(at("a.js", ["load(a)", "  .then(b);"], 1), []);
    assert.deepEqual(at("a.js", ["run(", "  load(a)", ");"], 2), []);
    assert.deepEqual(at("a.py", ["x = [", "    load(a)", "]"], 2), []);
    assert.deepEqual(planted("a.js", "for await (const x of y) {"), []);
    assert.deepEqual(planted("a.rs", "    let f = || true;"), []);
    for (const nothing of ['""', "0", "false", "[]", "null"]) assert.deepEqual(planted("a.js", `const n = x ?? ${nothing};`), [], "falls back to nothing either way");
    assert.deepEqual(planted("a.ts", "const m = new Map<string, number>();"), []);
  });

  // The same weak test in each language: it never looks at the limit itself.
  const projects = {
    python: { need: ["python3"], files: { "age.py": "def adult(age):\n    return age >= 18\n", "test_age.py": "import unittest\nfrom age import adult\n\nclass T(unittest.TestCase):\n    def test_it(self):\n        self.assertTrue(adult(30))\n" }, strong: ["test_age.py", "adult(30)", "adult(18)"], path: "age.py" },
    go: { need: ["go"], files: { "go.mod": "module age\n\ngo 1.21\n", "age.go": "package age\n\nfunc Adult(age int) bool {\n\treturn age >= 18\n}\n", "age_test.go": "package age\n\nimport \"testing\"\n\nfunc TestAdult(t *testing.T) {\n\tif !Adult(30) {\n\t\tt.Fatal()\n\t}\n}\n" }, strong: ["age_test.go", "Adult(30)", "Adult(18)"], path: "age.go" },
    rust: { need: ["cargo"], files: { "Cargo.toml": '[package]\nname = "age"\nversion = "0.1.0"\nedition = "2021"\n', "Cargo.lock": 'version = 3\n\n[[package]]\nname = "age"\nversion = "0.1.0"\n', "src/lib.rs": "pub fn adult(age: u8) -> bool {\n    age >= 18\n}\n", "tests/age.rs": "#[test]\nfn adults() {\n    assert!(age::adult(30));\n}\n" }, strong: ["tests/age.rs", "adult(30)", "adult(18)"], path: "src/lib.rs" },
  };
  for (const [name, { need, files, strong, path }] of Object.entries(projects)) {
    const missing = need.find((tool) => spawnSync(tool, [tool === "go" ? "version" : "--version"]).error);
    it(`finds the untested limit in a real ${name} project, and sees when it is tested`, { skip: missing && `${missing} is not installed` }, () => {
      const dir = tmpDir(`mu-${name}-`);
      write(dir, ".gitignore", "__pycache__/\ntarget/\n");
      initGit(dir);
      git(dir, ["branch", "-M", "main"]);
      for (const [file, text] of Object.entries(files)) write(dir, file, text);
      runNode([GATE, "init", "--cwd", dir]);
      const weak = mutate(dir);
      assert.equal(weak.code, 0, weak.text);
      assert.deepEqual(weak.report.missed.map((m) => [m.path, m.from, m.to]), [[path, ">=", ">"]], weak.text);
      write(dir, strong[0], files[strong[0]].replace(strong[1], strong[2]));
      const good = mutate(dir);
      assert.deepEqual([good.report.missed, good.report.noticed, good.report.unclear], [[], 1, 0], good.text);
    });
  }

  it("plants a bug in Go that compiles, though go vet would refuse it", { skip: spawnSync("go", ["version"]).error && "go is not installed" }, () => {
    const dir = tmpDir("mu-go-");
    write(dir, "go.mod", "module a\n\ngo 1.21\n");
    write(dir, "a_test.go", 'package a\n\nimport "testing"\n\nfunc TestBig(t *testing.T) {\n\tif !Big(5) {\n\t\tt.Fatal()\n\t}\n}\n');
    initGit(dir);
    git(dir, ["branch", "-M", "main"]);
    write(dir, "a.go", "package a\n\nfunc Big(n int) bool {\n\treturn n >= 1 && n > 1\n}\n");
    runNode([GATE, "init", "--cwd", dir]);
    assert.deepEqual(mutate(dir).report.missed.map((m) => m.now), ["return n > 1 && n > 1"]);
  });

  const places = { "at the top": { at: "" }, "below the top": { at: "svc/", argv: ["go", "-C", "svc", "test", "-json", "./..."] }, "in a file with a build tag": { at: "", tag: "//go:build slow\n\n", argv: ["go", "test", "-json", "-tags", "slow", "./..."] } };
  for (const [place, { at, argv, tag = "" }] of Object.entries(places)) it(`does not count a bug that keeps Go from building as noticed, ${place}`, { skip: spawnSync("go", ["version"]).error && "go is not installed" }, () => {
    const dir = tmpDir("mu-go-");
    write(dir, `${at}go.mod`, "module a\n\ngo 1.21\n");
    write(dir, `${at}ok/ok_test.go`, 'package ok\n\nimport "testing"\n\nfunc TestOk(t *testing.T) {}\n');
    write(dir, `${at}a_test.go`, `${tag}package a\n\nimport "testing"\n\nfunc TestLast(t *testing.T) {\n\tif Last([]int{1, 2}) != 2 {\n\t\tt.Fatal()\n\t}\n}\n`);
    initGit(dir);
    git(dir, ["branch", "-M", "main"]);
    // Without the call, the import is unused, and Go refuses that. Other packages still run and pass.
    write(dir, `${at}a.go`, `${tag}package a\n\nimport "sort"\n\nfunc Last(list []int) int {\n\tsort.Ints(list)\n\treturn list[len(list)-1]\n}\n`);
    if (!argv) runNode([GATE, "init", "--cwd", dir]);
    else write(dir, ".entropy/gate.json", JSON.stringify({ version: 1, checks: [{ id: "go", kind: "test", argv, parser: "go-test-json" }] }));
    const r = mutate(dir);
    assert.deepEqual([r.code, r.report.planted, r.report.unclear, r.report.noticed], [0, 1, 1, 0], r.text);
  });
});

describe("what mutate leaves alone", () => {

  it("changes code, not text, comments or patterns", () => {
    assert.equal(codeOnly("a.js", 'x("a >= b") // c && d').replace(/\x01+/g, "~"), "x(~) ~");
    for (const [path, text] of [["a.js", 'const s = "a >= b && c";'], ["a.js", "// a >= b"], ["a.tsx", "<Row x={1} /> {/* a >= b */}"], ["a.js", "const s = `a >= ${b} && c`;"], ["a.js", "const r = /a && b/;"], ["a.py", "s = 'a >= b and c'"], ["a.py", "# a >= b"], ["a.go", "s := `a >= b && c`"], ["a.rs", 'let s = r#"a >= "b" && c"#;']]) assert.deepEqual(planted(path, text), [], text);
    const doc = '"""a >= b\nand c >= d\n"""\n';
    assert.deepEqual(plan([row("a.py", "and c >= d", 2)], () => doc, 20).bugs, [], "a docstring over several lines");
  });

  it("leaves out lines that only report, and lines that delete or stop things", () => {
    for (const text of ["console.log(a >= b);", "logger.debug(a && b);", "if (a >= b) rmSync(path);", "if (old >= 3) await db.dropTable(x);", "process.exit(a >= b);"]) assert.deepEqual(planted("a.js", text), [], text);
    // Most names of such calls say more than the bare word.
    const calls = { "a.js": ["fs.unlinkSync(p)", "fs.rmdirSync(p)", "users.deleteMany(q)", "store.removeItem(k)", "destroyAll()", "clearTables()"], "a.py": ["os.removedirs(p)", "proc.terminate()", "session.delete_all()"], "a.rs": ["fs::remove_dir(p)"] };
    for (const [path, list] of Object.entries(calls)) for (const call of list) assert.deepEqual(planted(path, `if (a >= b) ${call};`), [], call);
    // A name handed over, or called in another way, deletes just as well.
    for (const text of ["if (a >= b) files.forEach(unlink);", "if (a >= b) paths.map(fs.rmSync);", "if (a >= b) await rm?.(p);", "if (a >= b) db.dropall();"]) assert.deepEqual(planted("a.js", text), [], text);
    for (const text of ["if (a >= b) store(removed);", "if (rooms >= b) go();", "if (a >= form) go();"]) assert.equal(planted("a.js", text).length, 1, text);
  });

  it("leaves out tests, generated files and code of others", () => {
    for (const path of ["a.test.js", "dist/a.js", "vendor/a.go", "api.pb.go", "test_a.py"]) assert.deepEqual(planted(path, "if (a >= b) x();"), [], path);
  });
});
