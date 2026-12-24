#!/usr/bin/env node
/**
 * Keep or revert one change, judged by a measurement this program takes itself.
 *
 *   climb.mjs <spec.json> [--cwd <dir>] [--json]
 *
 * Exit: 0 KEEP | 1 REVERT | 2 INVALID, not a fair test | 3 INCONCLUSIVE, not enough evidence
 *
 * The metric command prints a number, or JSON: {"value": n} or {"cases": {"<id>": n}},
 * optionally with "groups" (id to source item), "activations" and "answers_by".
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, hash16 } from "./rules.mjs";
import { resolveBase, runArgv, withWorktree } from "./gate.mjs";

export const EXIT = { KEEP: 0, REVERT: 1, INVALID: 2, INCONCLUSIVE: 3 };
const LOG = ".entropy/climb.tsv";
const COLUMNS = ["at", "id", "status", "hypothesis", "change", "exam", "base", "head", "before", "after", "gain", "bound", "attempt", "runs", "cases", "note"];
const KEYS = new Set(["id", "hypothesis", "change", "direction", "min_effect", "runs", "base", "metric", "harness", "guard", "held_out", "goal", "min_cases", "max_attempts", "timeout_ms", "setup"]);

const isArgv = (v) => Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === "string" && a);

export function checkSpec(s) {
  const why = [];
  for (const key of Object.keys(s)) if (!KEYS.has(key)) why.push(`unknown setting "${key}"; this tool takes the measurements itself`);
  for (const key of ["id", "hypothesis", "change"]) if (typeof s[key] !== "string" || !s[key].trim()) why.push(`${key} is missing`);
  if (!["higher", "lower"].includes(s.direction)) why.push('direction must be exactly "higher" or "lower"');
  if (!(typeof s.min_effect === "number" && Number.isFinite(s.min_effect) && s.min_effect > 0)) why.push("min_effect must be a number above 0");
  if (!Number.isInteger(s.runs) || s.runs < 3) why.push("runs must be 3 or more on each side");
  for (const key of ["metric", "guard"]) if (!isArgv(s[key])) why.push(`${key} must be a command as a list of strings`);
  for (const key of ["held_out", "setup"]) if (s[key] !== undefined && !isArgv(s[key])) why.push(`${key} must be a command as a list of strings`);
  if (!isArgv(s.harness)) why.push("harness must list the files that do the measuring, including the test cases");
  if (s.goal !== undefined && !["better", "simpler"].includes(s.goal)) why.push('goal must be "better" or "simpler"');
  return why;
}

// ------------------------------------------------------------------ arithmetic

const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
export const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Upper tail of Student's t by Simpson's rule on t = tan(x) * sqrt(df). */
function tTail(t, df) {
  const from = Math.atan(t / Math.sqrt(df));
  const area = (a, n = 400) => {
    const h = (Math.PI / 2 - a) / n;
    let total = 0;
    for (let i = 0; i <= n; i++) total += Math.cos(a + i * h) ** (df - 1) * (i === 0 || i === n ? 1 : i % 2 ? 4 : 2);
    return (total * h) / 3;
  };
  return area(from) / (2 * area(0));
}

function tCritical(alpha, df) {
  let low = 0;
  let high = 1;
  while (tTail(high, df) > alpha) high *= 2;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (tTail(mid, df) > alpha) low = mid;
    else high = mid;
  }
  return high;
}

/** Lower end of a one-sided range for the mean gain over repeated runs. */
export function runBound(gains, alpha) {
  const m = mean(gains);
  const sd = Math.sqrt(gains.reduce((a, g) => a + (g - m) ** 2, 0) / (gains.length - 1));
  return sd === 0 ? m : m - (tCritical(alpha, gains.length - 1) * sd) / Math.sqrt(gains.length);
}

/** The same for paired cases, resampling whole source items so that copies count once. */
export function caseBound(gains, groups, alpha, rounds = 2000) {
  const byItem = new Map();
  for (const [id, gain] of Object.entries(gains)) {
    const item = groups?.[id] ?? id;
    byItem.set(item, [...(byItem.get(item) || []), gain]);
  }
  const items = [...byItem.values()];
  let seed = 20261224;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const means = [];
  for (let r = 0; r < rounds; r++) {
    let total = 0;
    let n = 0;
    for (let i = 0; i < items.length; i++) for (const g of items[Math.floor(next() * items.length)]) (total += g), n++;
    means.push(total / n);
  }
  means.sort((a, b) => a - b);
  return { bound: means[Math.floor(alpha * rounds)], independent: items.length };
}

export function judge({ mean: gain, bound, minEffect, goal = "better", simpler = false, independent = null, minCases = 0 }) {
  if (independent !== null && independent < minCases) {
    return { verdict: "INCONCLUSIVE", reason: `only ${independent} independent cases; ${minCases} are needed before a result means anything` };
  }
  if (goal === "simpler") {
    if (gain <= -minEffect) return { verdict: "REVERT", reason: "simpler, but worse by more than min_effect" };
    if (bound <= -minEffect) return { verdict: "INCONCLUSIVE", reason: "cannot rule out a loss as large as min_effect" };
    return simpler ? { verdict: "KEEP", reason: "simpler and no worse" } : { verdict: "INVALID", reason: "goal is simpler, but the change does not remove more lines than it adds" };
  }
  if (gain <= -minEffect) return { verdict: "REVERT", reason: "worse by at least min_effect" };
  if (gain < minEffect) return { verdict: "INCONCLUSIVE", reason: "the gain is smaller than min_effect" };
  if (bound <= 0) return { verdict: "INCONCLUSIVE", reason: "the gain is not larger than the noise between runs" };
  return { verdict: "KEEP", reason: "better, by more than the noise" };
}

// ----------------------------------------------------------------- measurement

const invalid = (why) => Object.assign(new Error(why), { invalid: true });

export function parseMeasure(stdout) {
  const last = stdout.trim().split("\n").pop() || "";
  let m;
  try {
    m = JSON.parse(last);
  } catch {
    throw invalid(`the metric's last line is not a number or JSON: ${JSON.stringify(last.slice(0, 80))}`);
  }
  if (typeof m === "number") m = { value: m };
  const cases = m?.cases;
  const values = cases ? Object.values(cases) : [m?.value];
  if (!values.length || !values.every((v) => typeof v === "number" && Number.isFinite(v))) throw invalid("the metric printed no usable number");
  if (m.answers_by && !["person", "record"].includes(m.answers_by)) throw invalid(`the right answers came from "${m.answers_by}"; score only against a person or an outside record`);
  return { ...m, value: cases ? mean(values) : m.value };
}

async function measureBoth(cwd, baseDir, argv, spec) {
  const sides = { before: [], after: [] };
  const once = async (side) => {
    const ran = await runArgv(argv, { cwd: side === "before" ? baseDir : cwd, timeoutMs: spec.timeout_ms || 600_000 });
    if (ran.timedOut) throw invalid(`the metric ran out of time on the ${side} side`);
    if (ran.code !== 0) throw invalid(`the metric failed on the ${side} side: ${ran.stderr.trim().split("\n").pop()}`);
    sides[side].push(parseMeasure(ran.stdout));
  };
  // Alternate which side goes first, so a slow drift of the machine cancels out.
  for (let i = 0; i < spec.runs; i++) for (const side of i % 2 ? ["after", "before"] : ["before", "after"]) await once(side);
  return sides;
}

function compare(sides, spec, alpha) {
  const sign = spec.direction === "higher" ? 1 : -1;
  const ids = (m) => (m.cases ? Object.keys(m.cases).sort().join("\n") : null);
  const all = [...sides.before, ...sides.after];
  if (new Set(all.map(ids)).size > 1) throw invalid("the two sides were scored on different cases");
  const flat = (list) => JSON.stringify(list.map((m) => m.cases ?? m.value));
  if (sides.after.some((m) => m.activations === 0) || flat(sides.before) === flat(sides.after)) {
    throw invalid("the change never reached the run: the changed part was not used, or both sides gave identical results");
  }
  const before = median(sides.before.map((m) => m.value));
  const after = median(sides.after.map((m) => m.value));
  if (all[0].cases) {
    const at = (list, id) => mean(list.map((m) => m.cases[id]));
    const gains = Object.fromEntries(Object.keys(all[0].cases).map((id) => [id, sign * (at(sides.after, id) - at(sides.before, id))]));
    return { before, after, gain: mean(Object.values(gains)), ...caseBound(gains, all[0].groups, alpha) };
  }
  const gains = sides.after.map((m, i) => sign * (m.value - sides.before[i].value));
  return { before, after, gain: mean(gains), bound: runBound(gains, alpha), independent: null };
}

// ------------------------------------------------------------------------- log

const cell = (v) => String(v ?? "").replace(/[\t\r\n]+/g, " ");

function readLog(path) {
  if (!existsSync(path)) return [];
  const [header, ...rows] = readFileSync(path, "utf8").split("\n").filter(Boolean);
  if (header !== COLUMNS.join("\t")) throw invalid(`${LOG} has an unexpected header`);
  return rows.filter((r) => r !== header).map((r) => Object.fromEntries(r.split("\t").map((v, i) => [COLUMNS[i], v])));
}

function writeRow(path, row) {
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) appendFileSync(path, `${COLUMNS.join("\t")}\n`);
  appendFileSync(path, `${COLUMNS.map((c) => cell(row[c])).join("\t")}\n`);
}

export async function climb(spec, { cwd, specPath }) {
  const result = { verdict: "INVALID", reasons: checkSpec(spec), warnings: [] };
  if (result.reasons.length) return result;
  const log = join(cwd, LOG);
  let row = null;
  try {
    const inside = specPath && !relative(cwd, specPath).startsWith("..") ? [`:(exclude,top)${relative(cwd, specPath)}`] : [];
    if (git(cwd, ["status", "--porcelain", "--", ":/", `:(exclude,top)${LOG}`, ":(exclude,top).entropy/review.jsonl", ...inside]).trim()) throw invalid("there is uncommitted work; commit it so the result can name what it measured");
    const base = resolveBase(cwd, spec.base);
    const head = git(cwd, ["rev-parse", "HEAD"]).trim();
    const judgeFiles = (commit) => git(cwd, ["ls-tree", "-r", commit, "--", ...spec.harness]).trim();
    const found = spec.harness.every((p) => git(cwd, ["ls-tree", "-r", base.commit, "--", p]).trim());
    if (!found) throw invalid("a file listed in harness does not exist on the base");
    if (judgeFiles(base.commit) !== judgeFiles(head)) throw invalid("the change also edits the measuring files; land those first, then measure");
    const exam = hash16(JSON.stringify([spec.metric, spec.direction, judgeFiles(head)]));

    const past = readLog(log);
    const done = past.filter((r) => r.status !== "STARTED");
    if (past.some((r) => r.id === spec.id)) throw invalid(`id ${spec.id} is already in the log; every attempt needs its own`);
    const attempt = done.filter((r) => r.exam === exam).length + 1;
    const limit = spec.max_attempts ?? 20;
    if (attempt > limit) throw invalid(`this exam is worn out after ${limit} attempts; use fresh cases`);
    const cut = past.filter((r) => r.status === "STARTED" && !done.some((d) => d.id === r.id));
    if (cut.length) result.warnings.push(`started but never finished: ${cut.map((r) => r.id).join(", ")}`);
    if (done.slice(-5).length === 5 && done.slice(-5).every((r) => r.status !== "KEEP")) result.warnings.push("five attempts without a keep: change the layer you work on, not the wording");

    row = { at: new Date().toISOString(), id: spec.id, status: "STARTED", hypothesis: spec.hypothesis, change: spec.change, exam, base: base.commit, head, attempt, runs: spec.runs };
    writeRow(log, row);

    // Each further try at the same exam must clear a higher bar, or luck wins in the end.
    const alpha = 0.05 / attempt;
    await withWorktree(cwd, base.commit, spec, async (dir) => {
      const guard = await runArgv(spec.guard, { cwd, timeoutMs: spec.timeout_ms || 600_000 });
      const main = compare(await measureBoth(cwd, dir, spec.metric, spec), spec, alpha);
      Object.assign(result, main, { attempt });
      if (guard.code !== 0) return Object.assign(result, { verdict: "REVERT", reasons: [`the guard failed (exit ${guard.code})`] });
      if (spec.held_out) {
        const held = compare(await measureBoth(cwd, dir, spec.held_out, spec), spec, alpha);
        result.held_out = held;
        if (attempt > 1) result.warnings.push(`the held-out cases have now informed ${attempt} attempts; call them development data and get fresh ones`);
        if (held.gain < 0) return Object.assign(result, { verdict: "REVERT", reasons: ["the held-out result got worse"] });
      }
      const [plus, minus] = git(cwd, ["diff", "--numstat", base.commit, head]).split("\n").reduce(([a, b], l) => [a + (parseInt(l, 10) || 0), b + (parseInt(l.split("\t")[1], 10) || 0)], [0, 0]);
      const { verdict, reason } = judge({ mean: main.gain, bound: main.bound, minEffect: spec.min_effect, goal: spec.goal, simpler: minus > plus, independent: main.independent, minCases: spec.min_cases ?? 10 });
      Object.assign(result, { verdict, reasons: [reason] });
      if (verdict === "KEEP" && main.independent === null && spec.runs < 20 && main.bound !== main.gain) result.warnings.push(`provisional: ${spec.runs} noisy runs show it was not worse, not that it is proven`);
    });
  } catch (err) {
    if (!err.invalid && !err.code) throw err;
    Object.assign(result, { verdict: "INVALID", reasons: [err.message] });
  }
  if (row) writeRow(log, { ...row, at: new Date().toISOString(), status: result.verdict, before: result.before, after: result.after, gain: result.gain, bound: result.bound, cases: result.independent, note: result.reasons.join("; ") });
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const args = [...argv];
  const json = args.includes("--json") && args.splice(args.indexOf("--json"), 1);
  const at = args.indexOf("--cwd");
  const cwd = resolve(at >= 0 ? args.splice(at, 2)[1] : ".");
  if (args.length !== 1 || args[0].startsWith("-")) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].split("\n").slice(2).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
    return EXIT.INVALID;
  }
  const specPath = resolve(args[0]);
  const result = await climb(JSON.parse(readFileSync(specPath, "utf8")), { cwd, specPath });
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    if (result.gain !== undefined) console.log(`  before ${result.before}, after ${result.after}; gain ${result.gain.toPrecision(4)}, at least ${result.bound.toPrecision(4)}; attempt ${result.attempt}`);
    for (const w of result.warnings) console.log(`  WARN ${w}`);
    console.log(`climb: ${result.verdict} (${result.reasons.join("; ")})`);
  }
  return EXIT[result.verdict];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`climb: INVALID (${err.message})`);
      process.exitCode = EXIT.INVALID;
    },
  );
}
