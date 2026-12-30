import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { grow, judgeGrowth, judgeQuick, judgeStuck, power } from "../scripts/climb.mjs";
import { git, initGit, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const CLIMB = join(REPO_ROOT, "scripts/climb.mjs");

// Real work of a known growth, so that no clock has to be faked.
const work = {
  constant: "export const work = () => 1;\n",
  linear: "export function work(n) {\n  let x = 1;\n  for (let i = 0; i < n * 400; i++) x = (x * 31 + i) % 1000003;\n  return x;\n}\n",
  square: "export function work(n) {\n  let x = 1;\n  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) x = (x * 31 + k) % 1000003;\n  return x;\n}\n",
  gap: "export function work(n) {\n  if (n > 1 && n < 1000) for (;;);\n  let x = 1;\n  for (let i = 0; i < n * 100000; i++) x = (x * 31 + i) % 1000003;\n  return x;\n}\n",
  cliff: "export function work(n) {\n  if (n > 3000) for (;;);\n  let x = 1;\n  for (let i = 0; i < n * 5000; i++) x = (x * 31 + i) % 1000003;\n  return x;\n}\n",
  even: "export function work(n) {\n  let x = 1;\n  for (let i = 0; i < n * 20000; i++) x = (x * 31 + i) % 1000003;\n  return x;\n}\n",
  fragile: "export function work(n) {\n  if (n > 20000) throw new Error('out of room');\n  let x = 1;\n  for (let i = 0; i < n * 9000; i++) x = (x * 31 + i) % 1000003;\n  return x;\n}\n",
};
const BENCH = 'import { work } from "../src/work.mjs";\nconsole.log(work(Number(process.argv[2])));\n';

/** A repo whose main holds `before`, with `after` in the files, not committed. Null leaves the file out. */
function repo(before, after) {
  const dir = tmpDir("gr-");
  write(dir, "README.md", "x\n");
  if (before) write(dir, "src/work.mjs", work[before]);
  initGit(dir);
  git(dir, ["branch", "-M", "main"]);
  git(dir, ["switch", "-c", "work"]);
  if (after) write(dir, "src/work.mjs", work[after]);
  write(dir, "bench/work.mjs", BENCH);
  return dir;
}
const measure = (cwd, more = {}) => grow({ cwd, command: ["node", "bench/work.mjs", "{n}"], enough: 130, ...more });

/** The other test files keep the machine busy. When that spoils a measurement, it asks to be tried again. */
async function settled(look) {
  for (let i = 0; ; i++) {
    const r = await look();
    if (i === 5 || !/try again/.test(r.reason ?? r.stdout)) return r;
  }
}

describe("grow compares how the cost of two versions grows", () => {
  it("fails a change that makes the cost grow faster, though the benchmark is new and nothing is committed", async () => {
    const dir = repo("linear", "square");
    const status = git(dir, ["status", "--porcelain"]);
    const r = await settled(() => measure(dir));
    assert.equal(r.verdict, "FAIL", JSON.stringify(r));
    assert.ok(r.after.power - r.before.power > 0.5, JSON.stringify(r));
    assert.equal(git(dir, ["status", "--porcelain"]), status);
    assert.deepEqual(r.warnings, []);
  });

  it("lets each version run its own program, however the command names it", async () => {
    const dir = repo("linear", "square");
    git(dir, ["stash", "-u", "-q"]);
    // The program under test takes the size itself. On the base it is the old one.
    const program = 'import { work } from "./src/work.mjs";\nconsole.log(work(Number(process.argv[2])));\n';
    write(dir, "index.mjs", program);
    write(dir, "package.json", '{ "main": "index.mjs" }\n');
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "program"]);
    git(dir, ["branch", "-f", "main"]);
    write(dir, "index.mjs", `${work.square}\nconsole.log(work(Number(process.argv[2])));\n`);
    const r = await settled(() => measure(dir, { command: ["node", ".", "{n}"] }));
    assert.equal(r.verdict, "FAIL", JSON.stringify(r));
    assert.match(r.warnings.join(" "), /index\.mjs.*each version ran its own/);
    // The same file under other names, also in the middle of an argument.
    const other = join(tmpDir("gr my link-"), "to repo");
    symlinkSync(dir, other);
    for (const name of [dir, realpathSync(dir), other]) {
      const path = join(name, "index.mjs");
      for (const command of [["node", path, "{n}"], ["sh", "-c", `node "${path}" {n}`], ["node", `--import=${path}`, "x.mjs", "{n}"]]) {
        const outside = await measure(dir, { command });
        assert.deepEqual([outside.verdict, /by its path from the top/.test(outside.reason)], ["INVALID", true], JSON.stringify([command, outside]));
      }
    }
  });

  it("gives the old version a new benchmark with the new files beside it, and says when one of them differs", async () => {
    const dir = repo("linear", "square");
    write(dir, "bench/size.mjs", "export const size = Number(process.argv[2]);\n");
    write(dir, "bench/work.mjs", 'import { work } from "../src/work.mjs";\nimport { size } from "./size.mjs";\nconsole.log(work(size));\n');
    const r = await settled(() => measure(dir));
    assert.deepEqual([r.verdict, r.warnings], ["FAIL", []], JSON.stringify(r));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "bench"]);
    git(dir, ["branch", "-f", "main"]);
    write(dir, "bench/size.mjs", "export const size = Number(process.argv[2]) * 1;\n");
    assert.match((await measure(dir)).warnings.join(" "), /bench\/size\.mjs.*each version ran its own/);
  });

  it("does not overlook a run that never ends", async () => {
    const dir = repo("even", "cliff");
    const r = await settled(() => measure(dir, { patience: 1500, enough: 300 }));
    assert.equal(r.verdict, "FAIL", JSON.stringify(r));
    assert.match(`${r.reason} ${r.warnings}`, /over 1.5 seconds for 4000/);
  });

  it("does not count a repeat that ran out of time as a time", async () => {
    const dir = repo(null, "gap");
    const r = await measure(dir, { from: 1000, to: 1000, atMost: 1.5, patience: 1500 });
    assert.deepEqual([r.verdict, /over 1.5 seconds/.test(r.reason)], ["INVALID", true], JSON.stringify(r));
  });

  it("judges code that has not changed only by a limit", async () => {
    const dir = repo("square", "square");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "bench"]);
    git(dir, ["branch", "-f", "main"]);
    const free = await measure(dir);
    assert.deepEqual([free.verdict, /nothing changed/.test(free.reason)], ["INVALID", true], JSON.stringify(free));
    const held = await settled(() => measure(dir, { atMost: 1.2 }));
    assert.deepEqual([held.verdict, held.before, held.warnings], ["FAIL", null, []], JSON.stringify(held));
  });

  it("passes the way back", async () => {
    const dir = repo("square", "linear");
    const better = await settled(() => measure(dir));
    assert.equal(better.verdict, "PASS", JSON.stringify(better));
  });

  it("holds new code to a limit, and without one says only what it saw", async () => {
    const dir = repo(null, "square");
    const free = await measure(dir);
    assert.equal(free.verdict, "INCONCLUSIVE", JSON.stringify(free));
    assert.match(free.reason, /--at-most/);
    assert.ok(free.after.power > 1.2, JSON.stringify(free));
    assert.equal((await settled(() => measure(dir, { atMost: 1.2 }))).verdict, "FAIL");
  });

  it("never calls a time that does not change with the size a pass", async () => {
    const r = await measure(repo("constant", "constant"), { to: 8000 });
    assert.equal(r.verdict, "INCONCLUSIVE", JSON.stringify(r));
    assert.match(r.reason, /does the command use/);
  });

  it("uses the sizes that worked when a larger one fails, and says so", async () => {
    const dir = repo("fragile", "fragile");
    const r = await settled(() => measure(dir, { enough: 5000 }));
    assert.equal(r.verdict, "PASS", JSON.stringify(r));
    assert.match(r.warnings.join(" "), /out of room/);
  });

  it("is invalid where nothing can be measured", async () => {
    const dir = repo("linear", "linear");
    assert.match((await measure(dir, { command: ["node", "bench/work.mjs"] })).reason, /\{n\}/);
    assert.match((await measure(dir, { command: ["node", "bench/none.mjs", "{n}"] })).reason, /none\.mjs/);
    assert.match((await measure(dir, { from: 2000, to: 1000 })).reason, /--from is above --to/);
    for (const r of [await measure(dir, { command: ["node", "bench/work.mjs"] }), await measure(dir, { command: ["node", "bench/none.mjs", "{n}"] })]) assert.equal(r.verdict, "INVALID");
  });

  it("answers on the command line, with an exit code for each answer", async () => {
    const dir = repo("linear", "square");
    const run = await settled(() => runNode([CLIMB, "grow", "--", "node", "bench/work.mjs", "{n}"], dir));
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /before +n\^[\d.]+.*\n.*now +n\^[\d.]+/);
    assert.match(run.stdout, /growth: FAIL \(.*twice the input/i);
    for (const wrong of [["--cwd", dir], ["--cwd", dir, "--at-most", "much"], ["--cwd", dir, "--from", "0"], ["--cwd", dir, "--size", "5"], ["--cwd"]]) assert.equal(runNode([CLIMB, "grow", ...wrong, "--", ...(wrong.length === 2 ? [] : ["node", "bench/work.mjs", "{n}"])]).code, 2, wrong.join(" "));
    const json = runNode([CLIMB, "grow", "--json", "--cwd", dir, "--to", "2000", "--", "node", "-e", "0", "{n}"]);
    assert.deepEqual([json.code, JSON.parse(json.stdout).verdict], [3, "INCONCLUSIVE"], json.stdout);
  });
});

describe("the arithmetic of growth", () => {
  it("reads the power from times that double, quadruple or barely more than double", () => {
    const at = (f) => [1000, 2000, 4000].map((n) => [n, f(n)]);
    assert.equal(power(at((n) => n)).toFixed(2), "1.00");
    assert.equal(power(at((n) => n * n)).toFixed(2), "2.00");
    assert.ok(power(at((n) => n * Math.log2(n))) < 1.2);
    assert.equal(power([[1000, 5], [2000, 10]]), 1);
    assert.equal(power([[1000, 5]]), null, "one point says nothing");
    assert.equal(power([[1000, 0], [2000, 5], [4000, 10]]), 1, "nor does a time of nothing");
  });

  it("decides only when every repeat agrees", () => {
    assert.equal(judgeGrowth({ before: [1, 1.1, 1], after: [2, 1.9, 2] }).verdict, "FAIL");
    assert.equal(judgeGrowth({ before: [1, 1.1, 1], after: [1.2, 1.1, 1.3] }).verdict, "PASS");
    assert.equal(judgeGrowth({ before: [1, 1.1, 1], after: [1.7, 1.1, 1.2] }).verdict, "INCONCLUSIVE");
    assert.equal(judgeGrowth({ before: null, after: [2, 2, 2] }).verdict, "INCONCLUSIVE");
    assert.equal(judgeGrowth({ before: null, after: [2, 2, 2], atMost: 1.5 }).verdict, "FAIL");
    assert.equal(judgeGrowth({ before: null, after: [1, 1.6, 1.2], atMost: 1.5 }).verdict, "INCONCLUSIVE");
    // As steep as before is no excuse for being over a limit that was set.
    assert.equal(judgeGrowth({ before: [2, 2, 2], after: [2, 2, 2], atMost: 1.5 }).verdict, "FAIL");
    assert.equal(judgeGrowth({ before: [2, 2, 2], after: [2, 2, 2] }).verdict, "PASS");
  });

  it("knows how steep a run that never ended is at least", () => {
    const now = { largest: 2000, took: 100, stuck: { n: 4000, ms: 29_900 } };
    const old = { largest: 64_000, took: 600, powers: [1, 1, 1] };
    assert.equal(judgeStuck(old, now).verdict, "FAIL");
    assert.equal(judgeStuck(null, now, 1.5).verdict, "FAIL");
    assert.equal(judgeStuck(null, now), null, "nothing to hold it against");
    assert.equal(judgeStuck({ ...old, stuck: now.stuck }, now), null, "the old one got stuck as well");
    assert.equal(judgeStuck({ ...old, stuck: { n: 128_000, ms: 29_900 } }, now).verdict, "FAIL", "but only at a far larger size");
    assert.equal(judgeStuck(old, { largest: 2000, took: 20_000, stuck: { n: 4000, ms: 29_900 } }), null, "twice as long is no more than before");
    assert.equal(judgeStuck(old, { largest: 2000, took: 100 }), null);
    assert.equal(judgeStuck({ largest: 64_000, took: 10, powers: null }, now).verdict, "FAIL", "the old one did sixteen times as much in a moment");
    assert.equal(judgeStuck({ largest: 2000, took: 10, powers: null }, now), null, "the old one never got that far");
  });

  it("does not guess where one version is too quick to measure", () => {
    const quick = (largest, took) => ({ largest, took, powers: null });
    const slow = (largest, took, p) => ({ largest, took, powers: [p, p, p] });
    const say = (old, now, atMost) => judgeQuick(old, now, atMost).verdict;
    // Longer for a tiny part of the items, and steep by itself.
    assert.equal(say(quick(8_192_000, 24), slow(128_000, 638, 1.87)), "FAIL");
    assert.equal(say(quick(8_192_000, 24), slow(4_096_000, 600, 1.05)), "INCONCLUSIVE", "slower, but it may grow alike");
    assert.equal(say(quick(8_192_000, 24), slow(4_096_000, 600, 1.9)), "INCONCLUSIVE", "not far enough apart to say");
    assert.equal(say(quick(2_000, 24), slow(128_000, 638, 1.87)), "INCONCLUSIVE", "the old one broke down early");
    assert.equal(say(quick(8_192_000, 24), slow(128_000, 638, 1.87), 1.5), "FAIL", "over the limit that was set");
    // Up to eight million it hardly takes any time. However it grows, that does not matter there.
    assert.equal(say(slow(16_000, 1270, 1.98), quick(8_192_000, 26)), "PASS");
    assert.equal(say(slow(16_000, 1270, 1.98), quick(8_192_000, 0)), "PASS", "the old version shows that the size is used");
    assert.equal(say(quick(8_192_000, 30), quick(8_192_000, 40)), "PASS");
    assert.equal(say(null, quick(8_192_000, 40), 1.5), "PASS");
    // A square of small steps takes 99 ms for as many. That says nothing about how it grows.
    assert.equal(say(null, quick(8_192_000, 99), 1.5), "INCONCLUSIVE");
    assert.equal(say(quick(8_192_000, 30), quick(8_192_000, 99)), "INCONCLUSIVE");
    assert.equal(say(quick(4_000, 8), quick(4_000, 40)), "INCONCLUSIVE", "a few thousand are too few to say so");
    assert.equal(say(slow(16_000, 600, 2), quick(2_000, 40)), "INCONCLUSIVE");
    assert.equal(say(quick(8_192_000, 2), quick(8_192_000, 3)), "INCONCLUSIVE", "nothing shows that the size is used");
    assert.equal(say(null, quick(8_192_000, 3), 1.5), "INCONCLUSIVE");
    assert.equal(say(null, quick(8_192_000, 40)), "INCONCLUSIVE", "neither a limit nor an earlier version");
  });
});
