#!/usr/bin/env node
/**
 * Keep or revert one change, judged by a measurement this program takes itself.
 *
 *   climb.mjs <spec.json> [--cwd <dir>] [--json]
 *   climb.mjs grow [--cwd <dir>] [--base <ref>] [--at-most <power>] [--from <n>] [--to <n>] [--json] -- <command with {n}>
 *
 * Exit: 0 KEEP | 1 REVERT | 2 INVALID, not a fair test | 3 INCONCLUSIVE, not enough evidence
 * For grow: 0 PASS | 1 FAIL, cost grows faster than before or than allowed | 2 and 3 the same
 *
 * The metric command prints a number, or JSON: {"value": n} or {"cases": {"<id>": n}},
 * optionally with "groups" (id to source item), "activations" and "answers_by".
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, hash16, isMain, isOurCode } from "./rules.mjs";
import { commitNow, errorLine, resolveBase, runArgv, topOf, withCopy } from "./gate.mjs";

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
  for (const [key, least] of [["min_cases", 2], ["max_attempts", 1], ["timeout_ms", 1]]) if (s[key] !== undefined && !(Number.isInteger(s[key]) && s[key] >= least)) why.push(`${key} must be a whole number of ${least} or more`);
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

/** The share of the 5% risk each attempt may use. All attempts together never exceed it. */
export const alphaFor = (attempt) => 0.05 / (attempt * (attempt + 1));

/**
 * Lower end of a one-sided range for the mean gain over repeated runs. When all gains are equal
 * there is no spread to judge by, so `luck` says how often that happens by chance.
 */
export function runBound(gains, alpha, luck = 1) {
  if (gains.length < 2) return -Infinity;
  const m = mean(gains);
  const sd = Math.sqrt(gains.reduce((a, g) => a + (g - m) ** 2, 0) / (gains.length - 1));
  if (sd < 1e-12 * (Math.abs(m) + 1)) return luck <= alpha ? m : -Infinity;
  return m - (tCritical(alpha, gains.length - 1) * sd) / Math.sqrt(gains.length);
}

/** One number per source item, so that a copy adds nothing to the gain or to the evidence. */
function perItem(scores, groups) {
  const byItem = new Map();
  for (const [id, score] of Object.entries(scores)) byItem.set(groups?.[id] ?? id, [...(byItem.get(groups?.[id] ?? id) || []), score]);
  return [...byItem.values()].map(mean);
}

/** The same for paired cases, resampling whole source items so that copies count once. */
export function caseBound(gains, groups, alpha, rounds = 2000) {
  const items = perItem(gains, groups);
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
    for (let i = 0; i < items.length; i++) total += items[Math.floor(next() * items.length)];
    means.push(total / items.length);
  }
  means.sort((a, b) => a - b);
  // Resampling is too generous with few items, so the stricter of the two bounds counts.
  return { gain: mean(items), bound: Math.min(means[Math.floor(alpha * rounds)], runBound(items, alpha, 0.5 ** items.length)), independent: items.length };
}

export function judge({ mean: gain, bound, minEffect, goal = "better", simpler = false, counted = "", independent = null, minCases = 0 }) {
  if (independent !== null && independent < minCases) {
    return { verdict: "INCONCLUSIVE", reason: `only ${independent} independent cases; ${minCases} are needed before a result means anything` };
  }
  if (goal === "simpler") {
    if (gain <= -minEffect) return { verdict: "REVERT", reason: "simpler, but worse by more than min_effect" };
    if (bound <= -minEffect) return { verdict: "INCONCLUSIVE", reason: "cannot rule out a loss as large as min_effect" };
    return simpler ? { verdict: "KEEP", reason: `simpler and no worse (${counted})` } : { verdict: "INVALID", reason: `goal is simpler, but the change does not remove more lines than it adds (${counted || "nothing counted"}; tests, docs, lockfiles and data do not count)` };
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

async function measureBoth(base, head, argv, spec) {
  const sides = { before: [], after: [] };
  const once = async (side) => {
    const { dir, env } = side === "before" ? base : head;
    const ran = await runArgv(argv, { cwd: dir, env, timeoutMs: spec.timeout_ms || 600_000 });
    if (ran.timedOut) throw invalid(`the metric ran out of time on the ${side} side`);
    if (ran.code !== 0) throw invalid(`the metric failed on the ${side} side: ${errorLine(ran)} (each side is a clean copy, run from the top of the repository; make files that git ignores with setup)`);
    sides[side].push(parseMeasure(ran.stdout));
  };
  // Alternate which side goes first, so a slow drift of the machine cancels out.
  for (let i = 0; i < spec.runs; i++) for (const side of i % 2 ? ["after", "before"] : ["before", "after"]) await once(side);
  return sides;
}

export function compare(sides, spec, alpha, sameIsFine) {
  const sign = spec.direction === "higher" ? 1 : -1;
  const ids = (m) => (m.cases ? Object.keys(m.cases).sort().join("\n") : null);
  const all = [...sides.before, ...sides.after];
  if (new Set(all.map(ids)).size > 1) throw invalid("the two sides were scored on different cases");
  const flat = (m) => JSON.stringify(m.cases ? Object.entries(m.cases).sort() : m.value);
  const constant = (list) => new Set(list.map(flat)).size === 1;
  const same = constant(all);
  // A part may be used in some runs only, so all runs of a side are asked together.
  const used = (list) => list.filter((m) => m.activations > 0).length;
  const idle = (list) => !used(list) && list.some((m) => m.activations === 0);
  const never = (where) => invalid(`the changed part never ran ${where}, so this exam says nothing about it`);
  // A removal stops something from running, so there the part must have run before instead.
  const shown = used(sides.before) > 0;
  const stopped = idle(sides.after) && shown;
  if (spec.goal === "simpler" && idle(sides.before)) throw never("before the change");
  if (spec.goal !== "simpler" && idle(sides.after) && !stopped) throw never("after the change");
  const asked = spec.goal === "simpler" || stopped ? sides.before : sides.after;
  const rarely = used(asked) && used(asked) < asked.length ? `the changed part was used in only ${used(asked)} of ${asked.length} runs; more cases per run would test it better` : "";
  if (same && !sameIsFine) throw invalid("the change never reached the run: both sides gave identical results");
  const before = median(sides.before.map((m) => m.value));
  const after = median(sides.after.map((m) => m.value));
  const facts = { before, after, stopped, shown, rarely };
  if (same) return { ...facts, repeats: true, gain: 0, bound: 0, independent: all[0].cases ? perItem(all[0].cases, all[0].groups).length : null };
  // Two values are the least a noisy metric can have. This is how often both sides would look steady.
  const repeats = constant(sides.before) && constant(sides.after);
  const luck = repeats ? 0.25 ** sides.after.length : 1;
  const score = (m) => (m.cases ? mean(perItem(m.cases, all[0].groups)) : m.value);
  const byRun = sides.after.map((m, i) => sign * (score(m) - score(sides.before[i])));
  const overRuns = runBound(byRun, alpha, luck);
  if (!all[0].cases) return { ...facts, gain: mean(byRun), bound: overRuns, repeats, independent: null };
  const at = (list, id) => mean(list.map((m) => m.cases[id]));
  const gains = Object.fromEntries(Object.keys(all[0].cases).map((id) => [id, sign * (at(sides.after, id) - at(sides.before, id))]));
  const overCases = caseBound(gains, all[0].groups, alpha);
  // Noise can sit between cases or move a whole run. The gain has to clear both.
  return { ...facts, repeats, ...overCases, bound: Math.min(overCases.bound, overRuns) };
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

/** Every file that decides the score: those listed, and any the commands name themselves. */
function readExam(top, base, head, spec) {
  const list = (commit, path) => git(top, ["ls-tree", "-r", commit, "--", path]).trim();
  const named = [...spec.metric, ...(spec.held_out || [])].filter((a) => !a.startsWith("-"));
  if (named.some((a) => isAbsolute(a) && !relative(top, a).startsWith(".."))) throw invalid("name files inside the repository by a path from its top, so that each side runs its own");
  for (const path of spec.harness) if (!list(base, path)) throw invalid(`${path}, listed in harness, does not exist on the base`);
  const paths = new Set(spec.harness.map((p) => normalize(p)));
  for (const arg of named) if (!isAbsolute(arg) && !arg.startsWith("..") && /[./]/.test(arg) && (list(base, arg) || list(head, arg))) paths.add(normalize(arg));
  const read = (commit) => [...paths].map((p) => list(commit, p)).join("\n");
  if (read(base) !== read(head)) throw invalid("the change also edits the measuring files; land those first, then measure");
  if ([spec.metric, spec.held_out].some((c) => ["npm", "pnpm", "yarn", "bun"].includes(c?.[0]))) {
    const scripts = (commit) => JSON.stringify(JSON.parse(git(top, ["show", `${commit}:package.json`])).scripts || {});
    if (scripts(base) !== scripts(head)) throw invalid("the metric is a package script and the change edits those scripts; land that first, then measure");
  }
  // Known by content, so another spelling of the command is still the same exam.
  const blobs = [...new Set(read(head).split("\n").map((l) => l.split(/\s+/)[2]))].sort();
  return hash16(JSON.stringify([spec.direction, blobs]));
}

const moreRuns = (alpha) => `use more runs or cases, and at least ${Math.ceil(Math.log(alpha) / Math.log(0.25))} runs at this attempt`;

/** Lines added less lines removed in the files a person looks after, with the largest changes named. */
function countLines(top, base, head) {
  const files = git(top, ["diff", "--numstat", "--no-renames", "-z", base, head]).split("\0").map((l) => l.split("\t")).filter(([, , path]) => path && isOurCode(path)).map(([plus, minus, path]) => ({ path, net: (parseInt(plus, 10) || 0) - (parseInt(minus, 10) || 0) }));
  const largest = files.filter((f) => f.net).sort((a, b) => Math.abs(b.net) - Math.abs(a.net)).slice(0, 5);
  return { simpler: files.reduce((n, f) => n + f.net, 0) < 0, counted: largest.map((f) => `${f.path} ${f.net > 0 ? "+" : ""}${f.net}`).join(", ") };
}

// Files that decide which Python or Node packages are installed, known by parts of their names.
// Cargo and Go fetch their own for each copy.
const PACKAGES = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|bun\.lockb|pyproject\.toml|setup\.(?:py|cfg)|Pipfile|pixi\.toml|pylock[^/]*\.toml|environment\.ya?ml|[^/]*conda[^/]*\.ya?ml|[^/]*(?:requirement|constraint)[^/]*\.(?:txt|in)|[^/]*requirements\/.+\.(?:txt|in)|(?!Cargo\.)[^/]+\.lock)$/i;
// Any other list, known by what it holds: a pinned package on a line of its own, or conda's key.
const LISTED = [[/\.(?:txt|in)$/, /^[\w.-]+(?:\[[\w,-]+\])?\s*[=~]=\s*\d[\w.*]*\s*(?:[;#\\].*)?$/m], [/env[^/]*\.ya?ml$/i, /^dependencies:/m]];

const parsed = (text) => {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return { dependencies: text };
  }
};

/** The part of such a file that can change what gets installed. When unsure, all of it. */
function installs(path, text) {
  if (/package\.json$/.test(path)) return JSON.stringify(Object.entries(parsed(text)).filter(([key]) => /dependenc|overrides|resolutions|^(?:pnpm|workspaces|packageManager|engines)$/i.test(key)));
  if (/pyproject\.toml$/.test(path)) return text.split(/^(?=\[)/m).filter((part) => !/^\[+tool\.(?:ruff|black|isort|mypy|pyright|pylint|pytest|coverage|bandit)\b/.test(part)).join("").replace(/^version\s*=.*$/m, "").trim();
  return text;
}

function changedPackages(top, base, head) {
  const read = (commit, path) => {
    try {
      return git(top, ["show", `${commit}:${path}`]);
    } catch {
      return "";
    }
  };
  const lists = (p) => PACKAGES.test(p) || LISTED.some(([name, line]) => name.test(p) && (line.test(read(base, p)) || line.test(read(head, p))));
  return git(top, ["diff", "--name-only", "--no-renames", "-z", base, head]).split("\0").filter(Boolean).filter(lists).find((p) => installs(p, read(base, p)) !== installs(p, read(head, p)));
}

export async function climb(spec, { cwd, specPath }) {
  const result = { verdict: "INVALID", reasons: checkSpec(spec), warnings: [] };
  if (result.reasons.length) return result;
  const top = topOf(cwd);
  const log = join(top, LOG);
  let row = null;
  try {
    const inside = specPath && !relative(top, specPath).startsWith("..") ? [`:(exclude,top)${relative(top, specPath)}`] : [];
    if (git(top, ["status", "--porcelain", "--", ":/", `:(exclude,top)${LOG}`, ":(exclude,top).entropy/review.jsonl", ...inside]).trim()) throw invalid("there is uncommitted work; commit it so the result can name what it measured");
    const base = resolveBase(top, spec.base).commit;
    const head = git(top, ["rev-parse", "HEAD"]).trim();
    if (base === head) throw invalid("both sides are the same commit, so there is no change to judge");
    const exam = readExam(top, base, head, spec);
    const packages = !spec.setup && changedPackages(top, base, head);
    if (packages) throw invalid(`the change may alter dependencies (${packages}), so each side needs its own: set setup to the command that installs them`);

    const past = readLog(log);
    if (past.some((r) => r.id === spec.id)) throw invalid(`id ${spec.id} is already in the log; every attempt needs its own`);
    // Every start counts, or an unlucky run could be stopped and tried again for free.
    // They are also counted where all branches and worktrees look, since a log may stay on its branch.
    const tally = resolve(top, git(top, ["rev-parse", "--git-common-dir"]).trim(), "entropy-attempts");
    const tried = existsSync(tally) ? readFileSync(tally, "utf8").split("\n").filter((l) => l === exam).length : 0;
    const attempt = Math.max(tried, past.filter((r) => r.status === "STARTED" && r.exam === exam).length) + 1;
    const limit = spec.max_attempts ?? 20;
    if (attempt > limit) throw invalid(`this exam is worn out after ${limit} attempts; use fresh cases`);
    const done = past.filter((r) => r.status !== "STARTED");
    const cut = past.filter((r) => r.status === "STARTED" && !done.some((d) => d.id === r.id));
    if (cut.length) result.warnings.push(`started but never finished: ${cut.map((r) => r.id).join(", ")}`);
    if (done.length >= 5 && done.slice(-5).every((r) => r.status !== "KEEP")) result.warnings.push("five attempts without a keep: change the layer you work on, not the wording");

    row = { at: new Date().toISOString(), id: spec.id, status: "STARTED", hypothesis: spec.hypothesis, change: spec.change, exam, base, head, attempt, runs: spec.runs };
    writeRow(log, row);
    appendFileSync(tally, `${exam}\n`);

    const alpha = alphaFor(attempt);
    const copy = (commit, body) => withCopy(top, commit, { setup: spec.setup, commands: [spec.metric, spec.guard, ...(spec.held_out ? [spec.held_out] : [])] }, (dir, env) => body({ dir, env }));
    await copy(base, (before) => copy(head, async (after) => {
      const main = compare(await measureBoth(before, after, spec.metric, spec), spec, alpha, spec.goal === "simpler");
      Object.assign(result, main, { attempt });
      if (spec.held_out) {
        const held = compare(await measureBoth(before, after, spec.held_out, spec), spec, alpha, true);
        result.held_out = held;
        if (attempt > 1) result.warnings.push(`the held-out cases have now informed ${attempt} attempts; call them development data and get fresh ones`);
        if (held.gain <= -spec.min_effect) return Object.assign(result, { reasons: ["the held-out result got worse by at least min_effect"], verdict: "REVERT" });
        if (held.bound <= -spec.min_effect) return Object.assign(result, { reasons: [`the held-out result is too noisy to rule out a loss of min_effect; ${moreRuns(alpha)}`], verdict: "INCONCLUSIVE" });
      }
      // Last, so that whatever the guard writes cannot change what was measured.
      const guard = await runArgv(spec.guard, { cwd: after.dir, env: after.env, timeoutMs: spec.timeout_ms || 600_000 });
      if (guard.code !== 0) return Object.assign(result, { reasons: [`the guard failed: ${guard.timedOut ? "it ran out of time" : errorLine(guard)}`], verdict: "REVERT" });
      if (main.rarely) result.warnings.push(main.rarely);
      if (main.stopped && spec.goal !== "simpler") result.warnings.push("the changed part no longer runs after the change; right for a removal, a fault in anything else");
      const { verdict, reason } = judge({ mean: main.gain, bound: main.bound, minEffect: spec.min_effect, goal: spec.goal, ...countLines(top, base, head), independent: main.independent, minCases: spec.min_cases ?? 10 });
      if (verdict === "KEEP" && spec.goal === "simpler" && !main.shown) return Object.assign(result, { verdict: "INCONCLUSIVE", reasons: ['nothing shows that the exam used the part that was made simpler; let the metric print how often it ran, as {"value": 7, "activations": 12}'] });
      if (verdict === "KEEP" && main.independent === null && spec.runs < 20 && !main.repeats) result.warnings.push(`provisional: ${spec.runs} noisy runs show it was not worse, not that it is proven`);
      return Object.assign(result, { verdict, reasons: [verdict === "INCONCLUSIVE" && main.bound === -Infinity ? `equal results can still be luck; ${moreRuns(alpha)}` : reason] });
    }));
  } catch (err) {
    if (!err.invalid && !/^[a-z_]+$/.test(err.code || "")) throw err;
    Object.assign(result, { verdict: "INVALID", reasons: [err.message] });
  }
  if (row) writeRow(log, { ...row, at: new Date().toISOString(), status: result.verdict, before: result.before, after: result.after, gain: result.gain, bound: result.bound, cases: result.independent, note: result.reasons.join("; ") });
  return result;
}

// ---------------------------------------------------------------------- growth

const TAKES = 500; // Go on doubling until a run takes this many ms longer than one of size 1.
const COUNTS = 25; // Less than this drowns in the noise of a clock.
const PATIENCE = 30_000;
const REPEATS = 3;
const STEEPER = 0.5;
const DOES = 1e7; // What a processor gets done in a ms, at the very most.

/** The power p in "time grows like n^p", from the first to the last of `points` that a clock can tell from nothing. */
export function power(points) {
  const seen = points.filter(([, ms]) => ms > 0);
  if (seen.length < 2) return null;
  const [[n, ms], [more, longer]] = [seen[0], seen.at(-1)];
  return Math.log2(longer / ms) / Math.log2(more / n);
}

const twice = (p) => `${(2 ** p).toFixed(1)} times as long`;
const spent = ({ largest, took }) => `${Math.max(0, Math.round(took))} ms for ${largest}`;
/** The most that the power can be: whoever handles a million in 60 ms had no time for a square of steps. */
const ceiling = ({ largest, took }) => Math.log(Math.max(took, COUNTS) * DOES) / Math.log(largest);

/** Is it steeper than before, or than allowed? Every repeat has to agree, or the machine was too restless to tell. */
export function judgeGrowth({ before, after, atMost }) {
  const now = `twice the input takes ${twice(median(after))}`;
  const ask = (steeper, yes, no) => (steeper.every(Boolean) ? { verdict: "FAIL", reason: yes } : steeper.some(Boolean) ? { verdict: "INCONCLUSIVE", reason: `${now}, but the repeats do not agree; try again on a machine with less to do` } : { verdict: "PASS", reason: no });
  const limit = atMost && ask(after.map((p) => p > atMost), `${now}, and n^${atMost} was the limit`, `${now}, within the limit of n^${atMost}`);
  if (limit && limit.verdict !== "PASS") return limit;
  if (!before) return limit || { verdict: "INCONCLUSIVE", reason: `${now}; there is no earlier version to compare with, so name a limit, such as --at-most 1.5` };
  const both = `${now}, before it was ${twice(median(before))}`;
  return ask(after.map((p, i) => p - before[i] >= STEEPER), both, both);
}

/** The same question where one version, or both, is too quick to measure up to the largest size (its `powers` are null). */
export function judgeQuick(old, now, atMost) {
  const unsure = (reason) => ({ verdict: "INCONCLUSIVE", reason });
  if (now.powers) {
    const limit = atMost && judgeGrowth({ before: null, after: now.powers, atMost });
    if (limit && limit.verdict !== "PASS") return limit;
    const facts = `it takes ${spent(now)}, before it took ${spent(old)}`;
    if (now.powers.every((p) => p - ceiling(old) >= STEEPER)) return { verdict: "FAIL", reason: `${facts}; twice the input takes ${twice(median(now.powers))}` };
    return unsure(`${facts}; it is slower, but whether it also grows faster cannot be told. Go on with a larger --to`);
  }
  // Something has to show that the command uses the size at all.
  if (now.took < COUNTS && !(old?.powers || old?.took >= COUNTS)) return unsure(`it takes ${spent(now)}, too little to measure; does the command use {n}? If it is just fast, go on with a larger --to`);
  const tooSmall = unsure(`it takes ${spent(now)}, too small a size to tell how it grows; go on with a larger --to`);
  if (atMost) return ceiling(now) <= atMost ? { verdict: "PASS", reason: `it takes ${spent(now)}, too little to be over n^${atMost}` } : tooSmall;
  if (!old) return unsure(`it takes ${spent(now)}; there is no earlier version to compare with, so name a limit, such as --at-most 1.5`);
  if (now.largest < old.largest) return unsure(`it takes ${spent(now)} and got no further, before it took ${spent(old)}`);
  const room = (old.powers ? median(old.powers) : 1) + STEEPER;
  return ceiling(now) < room ? { verdict: "PASS", reason: `it takes ${spent(now)}, before it took ${spent(old)}` } : tooSmall;
}

/** The new version ran out of time one size further. How steep is that at least? Null if it proves nothing. */
export function judgeStuck(old, now, atMost) {
  if (!now.stuck) return null;
  const least = Math.log2(now.stuck.ms / Math.max(now.took, COUNTS));
  const facts = `it takes over ${+(now.stuck.ms / 1000).toFixed(1)} seconds for ${now.stuck.n}, after ${spent(now)}`;
  if (atMost && least > atMost) return { verdict: "FAIL", reason: `${facts}, and n^${atMost} was the limit` };
  if (!old || old.stuck?.n <= now.stuck.n) return null;
  return least - (old.powers ? median(old.powers) : ceiling(old)) >= STEEPER ? { verdict: "FAIL", reason: `${facts}; before it took ${spent(old)}` } : null;
}

/**
 * The files that the old version needs to run the command, and those that differ between the two. A path that is
 * new is a new benchmark, so the old version gets it, with the new files beside it. One that both versions have
 * may be the program that is measured, so each keeps its own.
 */
function readBenchmark(top, base, head, command) {
  const has = (commit, path) => git(top, ["ls-tree", "-r", "--name-only", "-z", commit, "--", path]).split("\0").filter(Boolean);
  const changed = (path, how) => git(top, ["diff", "--name-only", "--no-renames", `--diff-filter=${how}`, "-z", base, head, "--", `:(literal)${path}`]).split("\0").filter(Boolean);
  const [fresh, differ] = [new Set(), new Set()];
  for (const arg of command.filter((a) => a && !a.startsWith("-") && !a.includes("{n}") && !isAbsolute(a))) {
    const path = normalize(arg).replace(/\/$/, "");
    if (path.startsWith("..")) continue;
    const now = has(head, path);
    if (!now.length) continue;
    // The top folder is the whole project, not the place of a benchmark.
    const place = now.includes(path) && dirname(path) !== "." ? dirname(path) : path;
    if (!has(base, path).length) for (const file of changed(place, "A")) fresh.add(file);
    for (const file of changed(place, "MD")) differ.add(file);
  }
  return { fresh: [...fresh], differ: [...differ] };
}

/**
 * Does any absolute path within this text lead into `root`? Both versions would run the files as they are now.
 * A folder can have many names, so each path is followed to where it leads, however far it reaches in the text.
 */
function leadsInto(root, text) {
  for (const { index } of text.matchAll(/\//g)) {
    for (const end of [...text.slice(index + 1).matchAll(/[/\s"'`;,:)]|$/g)].map((m) => index + 1 + m.index)) {
      const path = text.slice(index, end);
      if (path.length > 1 && existsSync(path) && !relative(root, realpathSync(path)).startsWith("..")) return true;
    }
  }
  return false;
}

/** Double the size until a run takes long enough to be measured. Returns why that is impossible, or null. */
async function climbUp(side, time, { from, to, enough, patience }) {
  await time(side, 1); // The first run may compile, or read from a cold disk.
  const idle = [];
  for (let i = 0; i < REPEATS; i++) idle.push(await time(side, 1));
  if (idle.some((r) => r.failed)) return `it failed at 1: ${idle.find((r) => r.failed).failed}`;
  side.idle = median(idle.map((r) => r.ms));
  for (let n = from; n <= to; n *= 2) {
    let ran = await time(side, n);
    // Once more before it counts as slow: the machine may just have been busy.
    if (ran.slow || (!ran.failed && ran.ms - side.idle >= enough)) {
      const again = await time(side, n);
      if (!again.failed && again.ms < ran.ms) ran = again;
    }
    if (ran.failed) side.failed = `it failed at ${n}: ${ran.failed}`;
    if (ran.slow) side.stuck = { n, ms: patience - side.idle };
    if (ran.failed || ran.slow) break;
    Object.assign(side, { largest: n, took: ran.ms - side.idle });
    if (side.took >= enough) break;
  }
  return side.largest ? null : side.failed || `it takes over ${patience / 1000} seconds for ${from}; begin lower with --from`;
}

/**
 * Run a command at sizes that double, on the base and on the files as they are now, and compare how its cost
 * grows. `{n}` in the command stands for the size. The time a run of size 1 takes is start-up, and is left out.
 */
export async function grow({ cwd, base: named, command, from = 1_000, to = 10_000_000, atMost, enough = TAKES, patience = PATIENCE }) {
  const result = { verdict: "INVALID", reason: "", before: null, after: null, warnings: [] };
  const top = topOf(cwd);
  const time = async (side, n) => {
    const start = process.hrtime.bigint();
    const ran = await runArgv(command.map((a) => a.replaceAll("{n}", String(n))), { cwd: side.dir, env: side.env, timeoutMs: patience });
    return { ms: Number(process.hrtime.bigint() - start) / 1e6, slow: ran.timedOut, failed: ran.code !== 0 && !ran.timedOut ? errorLine(ran) : "" };
  };
  try {
    if (!command.some((a) => a.includes("{n}"))) throw invalid("the command has no {n}, so nothing tells it how much input to use");
    if (from > to) throw invalid(`--from is above --to: ${from} and ${to}`);
    const inside = command.find((a) => leadsInto(realpathSync(top), a));
    if (inside) throw invalid(`name ${inside} by its path from the top of the repository, so that each version runs its own`);
    const base = resolveBase(top, named).commit;
    const head = commitNow(top);
    const same = git(top, ["rev-parse", `${base}^{tree}`]) === git(top, ["rev-parse", `${head}^{tree}`]);
    if (same && !atMost) throw invalid("nothing changed since the base; name a limit, such as --at-most 1.5, to judge the code as it is");
    const { fresh, differ } = readBenchmark(top, base, head, command);
    if (differ.length) result.warnings.push(`${differ.slice(0, 3).join(", ")}${differ.length > 3 ? ` and ${differ.length - 3} more` : ""} changed, and each version ran its own. That is right for the code you measure, and wrong for what makes its input`);
    const config = join(top, ".entropy/gate.json");
    const options = { setup: existsSync(config) ? JSON.parse(readFileSync(config, "utf8")).setup : undefined, commands: [command] };
    await withCopy(top, base, options, (dirOld, envOld) => withCopy(top, head, options, async (dir, env) => {
      const now = { dir, env };
      const old = { dir: dirOld, env: envOld };
      const limits = { from, to, enough, patience };
      const trouble = await climbUp(now, time, limits);
      if (trouble) throw invalid(trouble);
      if (fresh.length) git(dirOld, ["checkout", "-q", head, "--", ...fresh.map((f) => `:(literal)${f}`)]);
      const lost = same ? "nothing changed" : await climbUp(old, time, limits);
      if (lost && !same) result.warnings.push(`no earlier version to compare with: ${lost}`);
      const sides = lost ? [now] : [old, now];
      for (const side of sides) {
        const who = side === now ? "" : "the earlier version: ";
        if (side.failed) result.warnings.push(who + side.failed);
        if (side.stuck) result.warnings.push(`${who}it takes over ${patience / 1000} seconds for ${side.stuck.n}`);
      }
      await repeat(sides, time);
      const earlier = lost ? null : old;
      const facts = (side) => side && { power: side.powers && median(side.powers), times: side.times };
      const judged = judgeStuck(earlier, now, atMost) || (sides.every((s) => s.powers) ? judgeGrowth({ before: earlier && old.powers, after: now.powers, atMost }) : judgeQuick(earlier, now, atMost));
      Object.assign(result, judged, { before: facts(earlier), after: facts(now) });
    }));
  } catch (err) {
    if (!err.invalid && !/^[a-z_]+$/.test(err.code || "")) throw err;
    Object.assign(result, { verdict: "INVALID", reason: err.message });
  }
  return result;
}

/** Measure the three largest sizes of every side that is slow enough, a few times and in turns. */
async function repeat(sides, time) {
  const slow = sides.filter((side) => side.took >= 4 * COUNTS);
  for (const side of sides) Object.assign(side, slow.includes(side) ? { powers: [], rounds: [] } : { powers: null, times: [[side.largest, side.took]] });
  for (let i = 0; i < REPEATS; i++) {
    // In turns, so that a machine that slows down does so for both.
    for (const side of i % 2 ? [...slow].reverse() : slow) {
      const points = [];
      for (const n of [side.largest / 4, side.largest / 2, side.largest]) {
        const ran = await time(side, n);
        if (ran.failed) throw invalid(`a run that worked before failed when it was repeated, at ${n}: ${ran.failed}`);
        points.push([n, ran.ms - side.idle]);
      }
      side.rounds.push(points);
      side.powers.push(power(points.filter(([, ms]) => ms >= COUNTS)));
    }
  }
  if (slow.some((side) => side.powers.includes(null))) throw invalid("a run that took long enough before was too quick when it was repeated; try again");
  for (const side of slow) side.times = side.rounds[0].map(([n], i) => [n, median(side.rounds.map((points) => points[i][1]))]);
}

const GROWTH = { PASS: 0, FAIL: 1, INVALID: 2, INCONCLUSIVE: 3 };

async function growMain(args) {
  const cut = args.indexOf("--");
  const [own, command] = cut < 0 ? [args, []] : [args.slice(0, cut), args.slice(cut + 1)];
  const options = { cwd: process.cwd(), command };
  const names = { "--cwd": "cwd", "--base": "base", "--from": "from", "--to": "to", "--at-most": "atMost" };
  const json = own.includes("--json");
  const rest = own.filter((a) => a !== "--json");
  while (rest.length) {
    const [name, value] = rest.splice(0, 2);
    if (!names[name] || value === undefined) throw invalid(`unknown or incomplete argument: ${name}`);
    options[names[name]] = ["--cwd", "--base"].includes(name) ? value : Number(value);
    if (!["--cwd", "--base"].includes(name) && !(Number(value) > 0)) throw invalid(`${name} needs a number above 0`);
  }
  const result = await grow({ ...options, cwd: resolve(options.cwd) });
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    const line = (name, side) => side && console.log(`  ${name.padEnd(7)} ${side.power === null ? "too quick" : `n^${side.power.toFixed(2)}`}   ${side.times.map(([n, ms]) => `${n}: ${(ms / 1000).toFixed(2)} s`).join("   ")}`);
    line("before", result.before);
    line("now", result.after);
    for (const w of result.warnings) console.log(`  WARN ${w}`);
    console.log(`growth: ${result.verdict} (${result.reason})`);
  }
  return GROWTH[result.verdict];
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "grow") return growMain(argv.slice(1));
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

if (isMain(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`climb: INVALID (${err.message})`);
      process.exitCode = EXIT.INVALID;
    },
  );
}
