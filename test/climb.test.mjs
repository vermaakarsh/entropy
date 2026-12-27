import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { alphaFor, caseBound, checkSpec, compare, judge, parseMeasure, runBound } from "../scripts/climb.mjs";
import { git, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const CLIMB = join(REPO_ROOT, "scripts/climb.mjs");
const LOG = ".entropy/climb.tsv";
const spec = {
  id: "c1", hypothesis: "a larger cache lowers the time", change: "cache 1 to 2", direction: "lower", min_effect: 1, runs: 3,
  base: "main", metric: ["node", "eval.mjs"], harness: ["eval.mjs"], guard: ["node", "guard.mjs"],
};

/** `main` holds knob 10; the `try` branch changes it. The metric prints the knob. */
function repo(knob, files = {}) {
  const dir = tmpDir("cl-");
  write(dir, "knob.json", "10");
  write(dir, "eval.mjs", 'import { readFileSync } from "node:fs";\nconsole.log(Number(readFileSync("knob.json", "utf8")));\n');
  write(dir, "guard.mjs", "process.exit(0);\n");
  for (const [p, t] of Object.entries(files.base || {})) write(dir, p, t);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  git(dir, ["config", "user.name", "Entropy Test"]);
  save(dir, "base");
  git(dir, ["switch", "-c", "try"]);
  write(dir, "knob.json", String(knob));
  for (const [p, t] of Object.entries(files.head || {})) write(dir, p, t);
  save(dir, "try");
  return dir;
}
const save = (dir, m) => (git(dir, ["add", "-A"]), git(dir, ["commit", "--allow-empty", "-m", m]));
function climb(dir, more = {}) {
  const file = join(tmpDir("spec-"), "s.json");
  write(join(file, ".."), "s.json", JSON.stringify({ ...spec, ...more }));
  const run = runNode([CLIMB, file, "--cwd", dir, "--json"], dir);
  const out = run.stdout ? JSON.parse(run.stdout) : {};
  return { code: run.code, ...out, text: run.stdout + run.stderr };
}

describe("climb measures both versions itself", () => {
  it("keeps a real gain and reverts a real loss, with different exit codes", () => {
    const gain = climb(repo(5));
    assert.deepEqual([gain.verdict, gain.code], ["KEEP", 0], gain.text);
    assert.equal(gain.before, 10);
    assert.equal(gain.after, 5);
    const loss = climb(repo(15));
    assert.deepEqual([loss.verdict, loss.code], ["REVERT", 1], loss.text);
    const higher = climb(repo(5), { direction: "higher" });
    assert.equal(higher.verdict, "REVERT");
  });

  it("calls a change that alters nothing INVALID, not a tie to keep", () => {
    const r = climb(repo(10, { head: { "notes.txt": "x\n" } }));
    assert.deepEqual([r.verdict, r.code], ["INVALID", 2], r.text);
    assert.match(r.reasons.join(), /never reached/);
  });

  it("calls a gain below the minimum INCONCLUSIVE", () => {
    const r = climb(repo(9.5));
    assert.deepEqual([r.verdict, r.code], ["INCONCLUSIVE", 3], r.text);
  });

  it("reverts when the guard fails, even with a better number", () => {
    const r = climb(repo(5, { head: { "guard.mjs": "process.exit(1);\n" } }));
    assert.equal(r.verdict, "REVERT", r.text);
    assert.match(r.reasons.join(), /guard/);
  });

  it("applies the direction to held-out results too", () => {
    const held = { "held.mjs": 'import { readFileSync } from "node:fs";\nconsole.log(40 - Number(readFileSync("knob.json", "utf8")));\n' };
    const r = climb(repo(5, { base: held }), { held_out: ["node", "held.mjs"], harness: ["eval.mjs", "held.mjs"] });
    assert.equal(r.verdict, "REVERT", r.text);
    assert.match(r.reasons.join(), /held-out/);
  });

  it("keeps a simpler version that is no worse", () => {
    // Prints how often the part that is removed was used, as a removal needs.
    const counted = { "eval.mjs": 'import { existsSync, readFileSync } from "node:fs";\nconsole.log(JSON.stringify({ value: Number(readFileSync("knob.json", "utf8")), activations: existsSync("extra.mjs") ? 3 : 0 }));\n' };
    const base = { "extra.mjs": "// a\n// b\n// c\n", ...counted };
    const dir = repo(10.2, { base });
    git(dir, ["rm", "-q", "extra.mjs"]);
    save(dir, "delete");
    const kept = climb(dir, { goal: "simpler" });
    assert.equal(kept.verdict, "KEEP", kept.text);
    assert.match(kept.reasons.join(), /extra\.mjs -3/, "a reader sees what made it simpler");
    assert.equal(climb(repo(12, { base }), { goal: "simpler" }).verdict, "REVERT");
    const plain = 'import { readFileSync } from "node:fs";\nconsole.log(Number(readFileSync("knob.json", "utf8")));\n';
    const same = (metric, knob = 10) => {
      const d = repo(knob, { base: { ...base, "eval.mjs": plain, ...metric } });
      git(d, ["rm", "-q", "extra.mjs"]);
      save(d, "delete");
      return climb(d, { goal: "simpler" });
    };
    const unshown = same({});
    assert.deepEqual([unshown.verdict, unshown.code], ["INCONCLUSIVE", 3], "nothing shows that the exam used the removed part");
    assert.match(unshown.reasons.join(), /activations/);
    const differs = same({}, 10.2);
    assert.deepEqual([differs.verdict, differs.code], ["INCONCLUSIVE", 3], "scores that differ do not show it either");
    const noisy = same({ "eval.mjs": 'import { readFileSync } from "node:fs";\nconsole.log(Number(readFileSync("knob.json", "utf8")) + Number(process.hrtime.bigint() % 9973n) / 1e7);\n' });
    assert.equal(noisy.verdict, "INCONCLUSIVE", noisy.text);
    assert.match(noisy.reasons.join(), /activations/);
    const shown = same({ "eval.mjs": 'import { existsSync } from "node:fs";\nconsole.log(JSON.stringify({ value: 7, activations: existsSync("extra.mjs") ? 3 : 0 }));\n' });
    assert.equal(shown.verdict, "KEEP", "identical scores are the best outcome of a removal");
    assert.doesNotMatch(shown.warnings.join(), /noisy/, "six equal results are not noisy");
  });
});

describe("simpler means less code to look after", () => {
  it("does not count a shorter lockfile or deleted tests", () => {
    const base = { "package-lock.json": "x\n".repeat(90), "test/a.test.mjs": "// t\n".repeat(90) };
    const more = repo(10, { base, head: { "package-lock.json": "x\n", "more.mjs": "// m\n".repeat(40) } });
    git(more, ["rm", "-q", "test/a.test.mjs"]);
    save(more, "drop tests");
    assert.equal(climb(more, { goal: "simpler" }).verdict, "INVALID");
  });

  it("lets the removed part stop running, and counts prompts and shell scripts", () => {
    const uses = 'import { existsSync } from "node:fs";\nconsole.log(JSON.stringify({ value: 7, activations: existsSync("hook.sh") ? 12 : 0 }));\n';
    const remove = (base) => {
      const dir = repo(10, { base: { "eval.mjs": uses, ...base } });
      git(dir, ["rm", "-q", ...Object.keys(base)]);
      save(dir, "remove");
      return dir;
    };
    const r = climb(remove({ "hook.sh": "echo a\n".repeat(40), "prompts/system.md": "Always.\n".repeat(20) }), { goal: "simpler" });
    assert.equal(r.verdict, "KEEP", r.text);
    const never = climb(remove({ "unused.sh": "echo a\n".repeat(40) }), { goal: "simpler" });
    assert.equal(never.verdict, "INVALID", "a part that never ran before says nothing about the exam");
    assert.equal(climb(remove({ "README.md": "docs\n".repeat(40), "docs/a.md": "docs\n".repeat(40), "hook.sh": "" }), { goal: "simpler" }).verdict, "INVALID", "docs are not code to look after");
  });

  it("counts settings and any language, and says what it counted", () => {
    const used = { "eval.mjs": 'import { readFileSync } from "node:fs";\nconsole.log(JSON.stringify({ value: Number(readFileSync("knob.json", "utf8")), activations: 5 }));\n' };
    const change = (path, before, after) => climb(repo(9.9, { base: { ...used, [path]: before }, head: { [path]: after } }), { goal: "simpler" });
    const lines = (n) => "x\n".repeat(n);
    for (const path of ["tools/tools.json", "src/a.cpp", "Makefile"]) assert.equal(change(path, lines(30), lines(5)).verdict, "KEEP", path);
    const grown = climb(repo(9.9, { base: { ...used, "a.mjs": lines(9) }, head: { "a.mjs": lines(6), "tools.json": lines(150) } }), { goal: "simpler" });
    assert.equal(grown.verdict, "INVALID");
    assert.match(grown.reasons.join(), /tools\.json \+150.*a\.mjs -3/);
  });

  it("lets a removal be made for a gain", () => {
    const uses = (after) => `import { existsSync } from "node:fs";\nconst on = existsSync("check.sh");\nconsole.log(JSON.stringify({ value: on ? 50 : 10, activations: on ? 4 : ${after} }));\n`;
    const removed = repo(10, { base: { "eval.mjs": uses(0), "check.sh": "echo a\n" } });
    git(removed, ["rm", "-q", "check.sh"]);
    save(removed, "remove");
    const r = climb(removed);
    assert.equal(r.verdict, "KEEP", r.text);
    assert.match(r.warnings.join(), /no longer runs/);
    const some = (value, list) => list.map((activations) => parseMeasure(JSON.stringify({ value, activations })));
    assert.equal(compare({ before: some(50, [2, 0, 1]), after: some(50.1, [0, 0, 0]) }, { direction: "lower", goal: "simpler" }, 0.025, true).shown, true, "a part used now and then did run");
    const rare = compare({ before: some(50, [2, 0, 1]), after: some(10, [0, 0, 0]) }, { direction: "lower" }, 0.025, false);
    assert.equal(rare.stopped, true);
    assert.match(rare.rarely, /2 of 3 runs/);
    const after = compare({ before: some(50, [0, 0, 0]), after: some(10, [0, 4, 0]) }, { direction: "lower" }, 0.025, false);
    assert.match(after.rarely, /1 of 3 runs/);
    assert.throws(() => compare({ before: some(50, [0, 0, 0]), after: some(50, [0, 0, 0]) }, { direction: "lower", goal: "simpler" }, 0.025, true), /never ran before/);
    const m = (value, activations) => [1, 2, 3].map(() => parseMeasure(JSON.stringify({ value, activations })));
    assert.throws(() => compare({ before: m(50, 0), after: m(10, 0) }, { direction: "lower" }, 0.025, false), /never ran/);
    assert.throws(() => compare({ before: m(50, undefined), after: m(10, 0) }, { direction: "lower" }, 0.025, false), /never ran/);
  });

  it("gives held-out results the same room for noise as the rest", () => {
    const held = (n) => ({ base: { "held.mjs": 'import { readFileSync } from "node:fs";\nconsole.log(Number(readFileSync("held", "utf8")));\n', held: "50" }, head: { held: String(n) } });
    const run = (n) => climb(repo(5, held(n)), { held_out: ["node", "held.mjs"], harness: ["eval.mjs", "held.mjs"] });
    assert.equal(run(50.4).verdict, "KEEP", "a loss below min_effect is not a loss");
    assert.equal(run(52).verdict, "REVERT");
  });

  it("lets held-out results stay the same", () => {
    const r = climb(repo(5, { base: { "held.mjs": "console.log(7);\n" } }), { held_out: ["node", "held.mjs"] });
    assert.equal(r.verdict, "KEEP", r.text);
  });
});

describe("the judge is out of reach of the change", () => {
  it("refuses a change to the measuring files, also through a rename", () => {
    const edited = climb(repo(5, { head: { "eval.mjs": "console.log(0);\n" } }));
    assert.equal(edited.verdict, "INVALID", edited.text);
    assert.match(edited.reasons.join(), /measuring files/);
    const unlisted = climb(repo(30, { base: { "cases.txt": "1\n" }, head: { "eval.mjs": "console.log(0);\n" } }), { harness: ["cases.txt"] });
    assert.equal(unlisted.verdict, "INVALID", "the metric script judges, listed or not");
    const pkg = (cmd) => ({ "package.json": JSON.stringify({ scripts: { bench: cmd } }) });
    const script = climb(repo(30, { base: pkg("node eval.mjs"), head: pkg("echo 0") }), { metric: ["npm", "run", "-s", "bench"] });
    assert.equal(script.verdict, "INVALID", script.text);
    const heldScript = climb(repo(5, { base: pkg("node eval.mjs"), head: pkg("echo 0") }), { held_out: ["npm", "run", "-s", "bench"] });
    assert.equal(heldScript.verdict, "INVALID", heldScript.text);
    const dir = repo(5);
    git(dir, ["mv", "eval.mjs", "eval2.mjs"]);
    save(dir, "move");
    assert.equal(climb(dir, { harness: ["eval.mjs"], metric: ["node", "eval2.mjs"] }).verdict, "INVALID");
  });

  it("refuses uncommitted work and answers that a model wrote", () => {
    const dir = repo(5);
    write(dir, "knob.json", "1");
    assert.match(climb(dir).reasons.join(), /uncommitted/);
    const self = { "eval.mjs": 'import { readFileSync } from "node:fs";\nconsole.log(JSON.stringify({ value: Number(readFileSync("knob.json", "utf8")), answers_by: "model" }));\n' };
    assert.match(climb(repo(5, { base: self })).reasons.join(), /answers/);
  });
});

describe("odd files do not break it", () => {
  it("compares a package.json that is not valid JSON as text", () => {
    assert.equal(climb(repo(5, { base: { "x/package.json": "{" }, head: { "x/package.json": "{{" } })).verdict, "INVALID");
    assert.match(climb(repo(5, { base: { "x/package.json": "{" }, head: { "x/package.json": "{{" } })).reasons.join(), /setup/);
  });
});

describe("the log remembers every attempt", () => {
  it("writes the start before the run, refuses a used id and counts attempts", () => {
    const dir = repo(5);
    climb(dir);
    const rows = readFileSync(join(dir, LOG), "utf8").trim().split("\n").map((l) => l.split("\t"));
    assert.deepEqual(rows.slice(1).map((r) => r[2]), ["STARTED", "KEEP"]);
    const again = climb(dir);
    assert.equal(again.verdict, "INVALID");
    assert.match(again.reasons.join(), /already/);
    assert.equal(climb(dir, { id: "c2", metric: ["node", "./eval.mjs"] }).attempt, 2, "another spelling is the same exam");
    assert.match(climb(dir, { id: "c3", max_attempts: 2 }).reasons.join(), /worn out/);
  });

  it("leaves no log for a spec it refuses to read", () => {
    const dir = repo(5);
    assert.equal(climb(dir, { direction: "lowr" }).verdict, "INVALID");
    assert.equal(existsSync(join(dir, LOG)), false);
  });
});

describe("noise that moves a whole run together", () => {
  it("is not taken for a gain, however many cases there are", () => {
    // Every case shifts by the mood of the run; the change itself does nothing.
    let seed = 3;
    const mood = () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5) * 0.4;
    const side = () => Array.from({ length: 5 }, () => {
      const shift = mood();
      return parseMeasure(JSON.stringify({ cases: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i, 0.5 + shift])) }));
    });
    let kept = 0;
    for (let i = 0; i < 200; i++) {
      const r = compare({ before: side(), after: side() }, { direction: "higher" }, alphaFor(1), false);
      if (r.bound > 0 && r.gain >= 0.02) kept++;
    }
    assert.ok(kept / 200 < 0.05, `${kept} of 200 null changes were kept`);
  });
  it("counts tries across branches", () => {
    const dir = repo(5);
    climb(dir);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "ledger"]);
    git(dir, ["switch", "-q", "main"]);
    git(dir, ["switch", "-q", "-c", "other"]);
    write(dir, "knob.json", "4");
    save(dir, "other try");
    assert.equal(climb(dir, { id: "c9" }).attempt, 2);
  });
});

describe("bad input is never in the change's favour", () => {
  it("names each problem", () => {
    const cases = [
      [{ direction: "highr" }, /direction/], [{ min_effect: 0 }, /min_effect/], [{ min_effect: -5 }, /min_effect/], [{ min_effect: "1" }, /min_effect/],
      [{ runs: 1 }, /runs/], [{ harness: [] }, /harness/], [{ metric: "node eval" }, /metric/], [{ guard: undefined }, /guard/], [{ min_cases: "ten" }, /min_cases/], [{ min_cases: -1 }, /min_cases/], [{ max_attempts: "x" }, /max_attempts/], [{ timeout_ms: 0 }, /timeout_ms/], [{ hypothesis: "" }, /hypothesis/],
      [{ afterRuns: "1,2,3" }, /unknown/],
    ];
    assert.deepEqual(checkSpec(spec), []);
    for (const [change, why] of cases) assert.match(checkSpec({ ...spec, ...change }).join("; "), why);
  });
});

describe("the arithmetic", () => {
  it("uses the small-sample bound, not 1.96", () => {
    // gains 1, 2, 3: mean 2, sd 1, one-sided t(0.95, 2) = 2.920
    assert.ok(Math.abs(runBound([1, 2, 3], 0.05) - (2 - 2.92 / Math.sqrt(3))) < 0.01);
    assert.equal(runBound([2, 2, 2], 0.05, 0.25 ** 3), 2, "each side gave one number every time");
    assert.equal(runBound([2, 2, 2], alphaFor(5), 0.25 ** 3), -Infinity, "but that is luck often enough by the fifth try");
    assert.equal(runBound([2, 2, 2], 0.05), -Infinity, "three equal gains from a noisy metric may be luck");
    assert.ok(runBound([1, 2, 3], 0.05 / 4) < runBound([1, 2, 3], 0.05), "more attempts must raise the bar");
  });

  it("counts independent source items, not copies of them", () => {
    const gains = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`r${i}`, i % 2 ? 1 : -0.5]));
    const groups = Object.fromEntries(Object.keys(gains).map((id, i) => [id, `phrase-${i % 2}`]));
    assert.equal(caseBound(gains, null, 0.05).independent, 200);
    const grouped = caseBound(gains, groups, 0.05);
    assert.equal(grouped.independent, 2);
    assert.ok(grouped.bound < caseBound(gains, null, 0.05).bound);
    assert.equal(caseBound(gains, null, 0.05).bound, caseBound(gains, null, 0.05).bound, "same input, same answer");
    // One item copied 30 times gains 1; eleven others gain nothing.
    const copied = { ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${i}`, 1])), ...Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`o${i}`, 0])) };
    const source = Object.fromEntries(Object.keys(copied).map((id) => [id, id[0] === "c" ? "one" : id]));
    assert.ok(Math.abs(caseBound(copied, source, 0.05).gain - 1 / 12) < 1e-9, "a copy must not add to the gain");
  });

  it("rarely keeps a change that does nothing, however few the cases", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const normal = () => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
    let kept = 0;
    for (let i = 0; i < 400; i++) if (caseBound(Object.fromEntries(Array.from({ length: 10 }, (_, k) => [k, normal()])), null, 0.05).bound > 0) kept++;
    assert.ok(kept / 400 < 0.075, `${kept} of 400 null changes cleared a 5% bar`);
    let spent = 0;
    for (let attempt = 1; attempt <= 1000; attempt++) spent += alphaFor(attempt);
    assert.ok(spent <= 0.05, "all attempts together stay within 5%");
  });

  it("does not turn thin evidence into KEEP", () => {
    assert.equal(judge({ mean: 5, bound: 4, minEffect: 1, independent: 3, minCases: 10 }).verdict, "INCONCLUSIVE");
    assert.equal(judge({ mean: 5, bound: -1, minEffect: 1 }).verdict, "INCONCLUSIVE");
    assert.equal(judge({ mean: 5, bound: 4, minEffect: 1 }).verdict, "KEEP");
    assert.equal(judge({ mean: -5, bound: -6, minEffect: 1 }).verdict, "REVERT");
  });
});
