/**
 * Review rounds as data: who reviewed which tree, what they found, how each finding
 * was answered. A model or a person writes the findings; this file only keeps count.
 *
 * `.entropy/review.jsonl` is append-only. State is always computed from it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./rules.mjs";
import { EXIT, bad, lastRunPath, resolveBase, summaryLine, treeId } from "./gate.mjs";

const LEDGER = ".entropy/review.jsonl";
const MAX_ROUNDS = 3;
const MAX_NOTES = 3;
const MAX_BODY_LINES = 60;
const SEVERITY = ["BLOCKER", "UNPROVEN-HIGH", "SHOULD-FIX", "NOTE"];
const BLOCKS = new Set(["BLOCKER", "UNPROVEN-HIGH"]);
const STATUS = ["fixed", "disproved", "accepted"];

const text = (v, min = 1) => typeof v === "string" && v.trim().length >= min;
const same = (a, b) => a.class === b.class && a.path === b.path && a.claim.trim().toLowerCase() === b.claim.trim().toLowerCase();

function load(cwd) {
  const path = join(cwd, LEDGER);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line, i) => {
    try {
      return JSON.parse(line);
    } catch {
      throw bad("bad_ledger", `${LEDGER} line ${i + 1} is not JSON`);
    }
  });
}

function append(cwd, events) {
  const path = join(cwd, LEDGER);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

/** The state of one change, folded from the ledger. */
export function fold(events, change) {
  const rounds = [];
  const findings = new Map();
  for (const e of events.filter((x) => x.change === change)) {
    if (e.type === "round") rounds.push({ ...e, verdict: null });
    if (e.type === "verdict") rounds[e.round - 1].verdict = e.verdict;
    if (e.type === "finding") findings.set(e.id, { ...e, answer: null });
    if (e.type === "answer") findings.get(e.id).answer = e;
  }
  const all = [...findings.values()];
  const byClass = new Map();
  for (const f of all.filter((x) => x.origin !== "pre-existing")) byClass.set(f.class, new Set([...(byClass.get(f.class) || []), f.round]));
  return {
    rounds, findings: all, last: rounds.at(-1) || null,
    open: all.filter((f) => !f.answer && f.origin !== "pre-existing" && f.severity !== "NOTE"),
    premise: [...byClass].filter(([, r]) => r.size > 1).map(([c]) => c),
  };
}

/** Finding classes met in two or more changes that no rule in gate.json covers yet. */
export function promotable(events, ruleIds) {
  const changes = new Map();
  for (const e of events) if (e.type === "finding" && e.origin !== "pre-existing") changes.set(e.class, new Set([...(changes.get(e.class) || []), e.change]));
  return [...changes].filter(([c, set]) => set.size > 1 && !ruleIds.includes(c)).map(([c]) => c);
}

function checkFinding(f, i, state) {
  const where = `finding ${i + 1}`;
  const refuse = (why) => {
    throw bad("bad_record", `${where}: ${why}`);
  };
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(f.class || "")) refuse("class must be a short slug such as empty-input");
  if (!SEVERITY.includes(f.severity)) refuse(`severity must be one of ${SEVERITY.join(", ")}`);
  if (!text(f.path) || !text(f.claim, 10)) refuse("needs a path and a claim of what goes wrong");
  if (f.severity === "BLOCKER") {
    const p = f.proof || {};
    const ran = text(p.command) && Number.isInteger(p.exit_code) && text(p.observed);
    if (!ran && !text(p.trace, 20)) refuse("a BLOCKER needs proof: {command, exit_code, observed}, or a code-path trace; otherwise use UNPROVEN-HIGH");
  }
  const old = state.findings.find((x) => same(x, f));
  if (old) refuse(`already raised as ${old.id}; do not repeat it`);
}

function checkAnswer(cwd, a, state) {
  const f = state.findings.find((x) => x.id === a.id);
  const refuse = (why) => {
    throw bad("bad_record", `answer ${a.id}: ${why}`);
  };
  if (!f) refuse("no such finding");
  if (!STATUS.includes(a.status)) refuse(`status must be one of ${STATUS.join(", ")}`);
  if (!text(a.evidence, 7)) refuse("needs evidence");
  if (a.status === "fixed") {
    try {
      git(cwd, ["merge-base", "--is-ancestor", "--end-of-options", a.evidence, "HEAD"]);
    } catch {
      refuse(`${a.evidence} is not a commit on this branch`);
    }
  } else if ((BLOCKS.has(f.severity) || a.status === "accepted") && !text(a.by)) {
    refuse("needs `by`: the author cannot close this one alone");
  }
}

function checkBody(body, lastRun, tree) {
  const problems = [];
  const sections = new Map(body.split(/^## /m).slice(1).map((s) => [s.split("\n")[0].trim(), s.split("\n").slice(1).join("\n").replace(/<!--[\s\S]*?-->/g, "").trim()]));
  for (const name of ["Why", "What changed", "Decisions", "Verification"]) if (!sections.get(name)) problems.push(`the "${name}" section is missing or empty`);
  if (body.split("\n").length > MAX_BODY_LINES) problems.push(`longer than ${MAX_BODY_LINES} lines`);
  const line = (sections.get("Verification") || "").split("\n").find((l) => l.includes("gate: "));
  if (!line || !line.includes("gate: PASS") || !line.includes(`tree=${tree.slice(0, 12)}`)) {
    problems.push(`Verification must hold the gate's last line for this exact tree:\n    ${lastRun ? summaryLine(lastRun) : "(run the gate first)"}`);
  }
  const rows = (sections.get("Decisions") || "").split("\n").filter((l) => l.startsWith("|")).slice(2).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
  for (const row of rows) if (row.length < 3 || !row[2]) problems.push(`nobody has answered: ${row[0]}`);
  return problems;
}

export async function reviewMain(args) {
  const { cwd } = args;
  const events = load(cwd);
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const change = branch === "HEAD" ? process.env.GITHUB_HEAD_REF || "" : branch;
  if (!change) throw bad("no_branch", "a review belongs to a branch; check one out first");
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  const tree = treeId(cwd);
  const lastRun = existsSync(lastRunPath(cwd)) ? JSON.parse(readFileSync(lastRunPath(cwd), "utf8")) : null;
  let state = fold(events, change);

  const say = (verdict, reason, lines = []) => {
    for (const line of lines) console.log(`  ${line}`);
    console.log(`review: ${verdict} (${reason}) change=${change} round=${state.rounds.length} head=${head.slice(0, 12)} tree=${tree.slice(0, 12)}`);
    return EXIT[verdict];
  };
  const list = (findings) => findings.map((f) => `${f.id} ${f.severity} [${f.class}] ${f.path}${f.line ? `:${f.line}` : ""} ${f.claim}`);
  const hints = () => {
    const config = join(cwd, ".entropy/gate.json");
    const ids = existsSync(config) ? (JSON.parse(readFileSync(config, "utf8")).rules || []).map((r) => r.id) : [];
    return [
      ...state.premise.map((c) => `PREMISE "${c}" came back in a later round. Stop patching cases: name the assumption they share, then reverse the default or replace the part.`),
      ...promotable([...load(cwd)], ids).map((c) => `PROMOTE "${c}" was found in two or more changes and no rule covers it. Hand it to prune.`),
    ];
  };

  if (args.start) {
    if (state.last && !state.last.verdict) return say("ERROR", "round_open", ["Record the open round first."]);
    if (state.open.length) return say("FAIL", "open_findings", ["Answer these before another round:", ...list(state.open)]);
    if (!lastRun || lastRun.verdict !== "PASS" || lastRun.tree !== tree) return say("ERROR", "gate_stale", ["No passing gate run covers this exact tree. Run the gate, then start."]);
    const round = state.rounds.length + 1;
    const bar = args.bar || state.last?.bar;
    if (!text(bar, 20)) return say("ERROR", "no_bar", ['Say what would block this change: --bar "Blocks: ..."']);
    if (round > MAX_ROUNDS && !text(args.owner, 5)) {
      return say("FAIL", "round_limit", [`${MAX_ROUNDS} rounds did not settle this, so the approach is probably wrong.`, 'Ask the owner: one more round, accept as it is, or rethink. Pass their exact words with --owner "...".']);
    }
    const from = state.last ? state.last.head : resolveBase(cwd, args.base).commit;
    append(cwd, [{ type: "round", change, round, head, tree, from, bar, ...(args.owner ? { owner: args.owner } : {}), at: new Date().toISOString() }]);
    state = fold(load(cwd), change);
    return say("PASS", "round_started", [
      `round ${round}. Bar: ${bar}`,
      `Read ${from.slice(0, 7)}..${head.slice(0, 7)}${round > 1 ? " only; earlier code was already reviewed" : ""}: git diff ${from.slice(0, 7)}..${head.slice(0, 7)}`,
      ...(state.findings.length ? ["Already raised, do not repeat:", ...list(state.findings)] : []),
      ...hints(),
    ]);
  }

  if (args.record) {
    const input = JSON.parse(readFileSync(args.record === "-" ? 0 : args.record, "utf8"));
    const findings = input.findings || [];
    const out = [];
    for (const a of input.answers || []) {
      checkAnswer(cwd, a, state);
      out.push({ type: "answer", change, id: a.id, status: a.status, evidence: a.evidence, ...(a.by ? { by: a.by } : {}), head });
    }
    if (input.verdict || findings.length) {
      if (!state.last || state.last.verdict) throw bad("no_round", "start a round before recording findings");
      if (state.last.tree !== tree) throw bad("stale_review", "the code changed after this round started");
      if (!["APPROVE", "CHANGES"].includes(input.verdict)) throw bad("bad_record", "verdict must be APPROVE or CHANGES");
      findings.forEach((f, i) => checkFinding(f, i, state));
      if (findings.filter((f) => f.severity === "NOTE").length > MAX_NOTES) throw bad("bad_record", `at most ${MAX_NOTES} NOTEs; keep the ones that matter`);
      const blocking = findings.filter((f) => f.origin !== "pre-existing" && BLOCKS.has(f.severity));
      if (input.verdict === "APPROVE" && blocking.length) throw bad("bad_record", "cannot APPROVE with a BLOCKER or UNPROVEN-HIGH open");
      const round = state.rounds.length;
      findings.forEach((f, i) => out.push({ type: "finding", change, round, id: `r${round}-${i + 1}`, class: f.class, severity: f.severity, origin: f.origin || "introduced", path: f.path, line: f.line, claim: f.claim, proof: f.proof }));
      out.push({ type: "verdict", change, round, verdict: input.verdict });
    }
    if (!out.length) throw bad("bad_record", "nothing to record");
    append(cwd, out);
    state = fold(load(cwd), change);
  }

  const { last, open } = state;
  if (!last) return say("ERROR", "not_reviewed", ["No review covers this change. Silence is not approval."]);
  if (!last.verdict) return say("ERROR", "round_open", hints());
  if (open.length) return say("FAIL", "open_findings", [...list(open), ...hints()]);
  if (last.tree !== tree) return say("ERROR", "stale_review", [`The last round covered ${last.head.slice(0, 7)}; the code has changed since. Run the gate and start another round.`, ...hints()]);
  if (last.verdict !== "APPROVE" && !args.record) return say("FAIL", "changes_requested", ["Every finding is answered. Start another round to have the answers checked."]);
  if (args.body) {
    const problems = checkBody(readFileSync(args.body, "utf8"), lastRun, tree);
    if (problems.length) return say("FAIL", "pr_body", problems);
  }
  return say("PASS", last.verdict === "APPROVE" ? "approved" : "answered", hints());
}
