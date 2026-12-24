#!/usr/bin/env node
/**
 * Single-variable keep/revert logger. Not a skill.
 *
 *   node scripts/climb.mjs --id ... --hypothesis ... --change ...
 *     --before-runs 1,2,3 --after-runs 1,2,3 --direction lower|higher
 *     --min-effect N --harness-hash H --env-id E --guardrail pass|fail
 *     [--held-out note] [--held-out-delta N] [--variables 1]
 *     [--expected-harness-hash H] [--log climb/decision.tsv]
 *     [--dry-run] [--json]
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HEADER =
  "id\thypothesis\tpyramid_level\tchange\tbefore\tafter\tdelta\tgate\tverdict\tnote\tharness_hash\tenv_id\tmin_effect\tguardrail\theld_out\tn_runs";

export function parseArgs(argv) {
  const out = { dryRun: false, json: false, variables: 1, log: "climb/decision.tsv" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--id") out.id = next();
    else if (a === "--hypothesis") out.hypothesis = next();
    else if (a === "--pyramid-level") out.pyramidLevel = next();
    else if (a === "--change") out.change = next();
    else if (a === "--before-runs") out.beforeRuns = next();
    else if (a === "--after-runs") out.afterRuns = next();
    else if (a === "--direction") out.direction = next();
    else if (a === "--min-effect") out.minEffect = next();
    else if (a === "--harness-hash") out.harnessHash = next();
    else if (a === "--expected-harness-hash") out.expectedHarnessHash = next();
    else if (a === "--env-id") out.envId = next();
    else if (a === "--guardrail") out.guardrail = next();
    else if (a === "--held-out") out.heldOut = next();
    else if (a === "--held-out-delta") out.heldOutDelta = next();
    else if (a === "--variables") out.variables = Number(next());
    else if (a === "--note") out.note = next();
    else if (a === "--log") out.log = next();
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else out.unknown = (out.unknown || []).concat(a);
  }
  return out;
}

export function parseRuns(value) {
  if (value == null || value === "") return [];
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const n = Number(s);
      if (!Number.isFinite(n)) throw new Error(`non-numeric run value: ${s}`);
      return n;
    });
}

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function decide(input) {
  const reasons = [];
  if (!input.harnessHash) reasons.push("missing harness_hash");
  if (!input.envId) reasons.push("missing env_id");
  if (input.minEffect == null || input.minEffect === "" || !Number.isFinite(Number(input.minEffect))) {
    reasons.push("missing min_effect");
  }
  if (!input.guardrail) reasons.push("missing guardrail check");
  if (input.expectedHarnessHash && input.harnessHash && input.expectedHarnessHash !== input.harnessHash) {
    reasons.push("harness_hash mismatch");
  }
  if (Number(input.variables) !== 1) reasons.push("not a single-variable change");

  let before;
  let after;
  try {
    before = parseRuns(input.beforeRuns);
    after = parseRuns(input.afterRuns);
  } catch (err) {
    reasons.push(err.message);
    before = [];
    after = [];
  }
  if (before.length === 0 || after.length === 0) reasons.push("missing run medians");

  if (reasons.length) {
    return {
      verdict: "INVALID",
      before: median(before),
      after: median(after),
      delta: null,
      nRuns: Math.min(before.length, after.length),
      reasons,
    };
  }

  const beforeMed = median(before);
  const afterMed = median(after);
  const rawDelta = afterMed - beforeMed;
  const direction = input.direction === "higher" ? "higher" : "lower";
  const signed = direction === "lower" ? beforeMed - afterMed : afterMed - beforeMed;
  const minEffect = Number(input.minEffect);
  const guardrail = String(input.guardrail).toLowerCase();
  const heldOutDelta = input.heldOutDelta == null || input.heldOutDelta === ""
    ? 0
    : Number(input.heldOutDelta);

  if (guardrail !== "pass") {
    return {
      verdict: "REVERT",
      before: beforeMed,
      after: afterMed,
      delta: rawDelta,
      nRuns: Math.min(before.length, after.length),
      reasons: ["guardrail failed"],
    };
  }
  if (Number.isFinite(heldOutDelta) && heldOutDelta < 0) {
    return {
      verdict: "REVERT",
      before: beforeMed,
      after: afterMed,
      delta: rawDelta,
      nRuns: Math.min(before.length, after.length),
      reasons: ["held-out split regressed"],
    };
  }
  if (signed >= minEffect) {
    return {
      verdict: "KEEP",
      before: beforeMed,
      after: afterMed,
      delta: rawDelta,
      nRuns: Math.min(before.length, after.length),
      reasons: [],
    };
  }
  if (signed <= -minEffect) {
    return {
      verdict: "REVERT",
      before: beforeMed,
      after: afterMed,
      delta: rawDelta,
      nRuns: Math.min(before.length, after.length),
      reasons: ["metric moved the wrong way past min_effect"],
    };
  }
  return {
    verdict: "INCONCLUSIVE",
    before: beforeMed,
    after: afterMed,
    delta: rawDelta,
    nRuns: Math.min(before.length, after.length),
    reasons: ["|delta| < min_effect"],
  };
}

function tsvEscape(value) {
  return String(value ?? "").replace(/\t/g, " ").replace(/\r?\n/g, " ");
}

export function formatRow(input, decision) {
  const gate = String(input.guardrail || "").toLowerCase() === "pass" ? "green" : "red";
  const note = [input.note, ...(decision.reasons || [])].filter(Boolean).join("; ");
  return [
    input.id || "",
    input.hypothesis || "",
    input.pyramidLevel || "",
    input.change || "",
    decision.before ?? "",
    decision.after ?? "",
    decision.delta ?? "",
    gate,
    decision.verdict,
    note,
    input.harnessHash || "",
    input.envId || "",
    input.minEffect ?? "",
    input.guardrail || "",
    input.heldOut || "",
    decision.nRuns ?? "",
  ]
    .map(tsvEscape)
    .join("\t");
}

export function appendRow(logPath, row) {
  const abs = resolve(logPath);
  if (!existsSync(abs)) {
    appendFileSync(abs, `${HEADER}\n${row}\n`);
    return;
  }
  const current = readFileSync(abs, "utf8");
  const prefix = current.endsWith("\n") || current.length === 0 ? "" : "\n";
  if (!current.startsWith("id\t")) {
    appendFileSync(abs, `${prefix}${HEADER}\n${row}\n`);
    return;
  }
  appendFileSync(abs, `${prefix}${row}\n`);
}

function printHelp() {
  console.log(`climb.mjs — single-variable keep/revert logger

Required: --id --hypothesis --change --before-runs --after-runs
          --min-effect --harness-hash --env-id --guardrail
Optional: --direction lower|higher --held-out --held-out-delta
          --variables --expected-harness-hash --log --dry-run --json
`);
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.unknown) {
    console.error(`unknown arguments: ${args.unknown.join(" ")}`);
    return 2;
  }
  const decision = decide(args);
  const row = formatRow(args, decision);
  const payload = { ...decision, row, dryRun: !!args.dryRun };
  if (!args.dryRun) appendRow(args.log, row);
  if (args.json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`climb: ${decision.verdict}`);
    if (decision.reasons.length) console.log(decision.reasons.join("; "));
    console.log(row);
    if (args.dryRun) console.log("(dry-run: log not written)");
  }
  if (decision.verdict === "INVALID") return 2;
  return 0;
}

const isDirect = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) process.exit(main());
