import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { caseBound, checkSpec, judge, runBound } from "../scripts/climb.mjs";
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
    const base = { "extra.mjs": "// a\n// b\n// c\n" };
    const dir = repo(10.2, { base });
    git(dir, ["rm", "-q", "extra.mjs"]);
    save(dir, "delete");
    assert.equal(climb(dir, { goal: "simpler" }).verdict, "KEEP");
    assert.equal(climb(repo(12, { base }), { goal: "simpler" }).verdict, "REVERT");
  });
});

describe("the judge is out of reach of the change", () => {
  it("refuses a change to the measuring files, also through a rename", () => {
    const edited = climb(repo(5, { head: { "eval.mjs": "console.log(0);\n" } }));
    assert.equal(edited.verdict, "INVALID", edited.text);
    assert.match(edited.reasons.join(), /measuring files/);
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

describe("the log remembers every attempt", () => {
  it("writes the start before the run, refuses a used id and counts attempts", () => {
    const dir = repo(5);
    climb(dir);
    const rows = readFileSync(join(dir, LOG), "utf8").trim().split("\n").map((l) => l.split("\t"));
    assert.deepEqual(rows.slice(1).map((r) => r[2]), ["STARTED", "KEEP"]);
    const again = climb(dir);
    assert.equal(again.verdict, "INVALID");
    assert.match(again.reasons.join(), /already/);
    assert.equal(climb(dir, { id: "c2" }).attempt, 2);
    assert.match(climb(dir, { id: "c3", max_attempts: 2 }).reasons.join(), /worn out/);
  });

  it("leaves no log for a spec it refuses to read", () => {
    const dir = repo(5);
    assert.equal(climb(dir, { direction: "lowr" }).verdict, "INVALID");
    assert.equal(existsSync(join(dir, LOG)), false);
  });
});

describe("bad input is never in the change's favour", () => {
  it("names each problem", () => {
    const cases = [
      [{ direction: "highr" }, /direction/], [{ min_effect: 0 }, /min_effect/], [{ min_effect: -5 }, /min_effect/], [{ min_effect: "1" }, /min_effect/],
      [{ runs: 1 }, /runs/], [{ harness: [] }, /harness/], [{ metric: "node eval" }, /metric/], [{ guard: undefined }, /guard/], [{ hypothesis: "" }, /hypothesis/],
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
    assert.equal(runBound([2, 2, 2], 0.05), 2);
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
  });

  it("does not turn thin evidence into KEEP", () => {
    assert.equal(judge({ mean: 5, bound: 4, minEffect: 1, independent: 3, minCases: 10 }).verdict, "INCONCLUSIVE");
    assert.equal(judge({ mean: 5, bound: -1, minEffect: 1 }).verdict, "INCONCLUSIVE");
    assert.equal(judge({ mean: 5, bound: 4, minEffect: 1 }).verdict, "KEEP");
    assert.equal(judge({ mean: -5, bound: -6, minEffect: 1 }).verdict, "REVERT");
  });
});
