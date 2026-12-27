/**
 * Review rounds as data: who reviewed which tree, what they found, how each finding
 * was answered. A model or a person writes the findings; this file only keeps count.
 *
 * `.entropy/review.jsonl` is append-only. State is always computed from it.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./rules.mjs";
import { EXIT, bad, lastRunPath, resolveBase, summaryLine, topOf, treeId } from "./gate.mjs";

const LEDGER = ".entropy/review.jsonl";
const LEDGERS = [LEDGER, ".entropy/climb.tsv"];
const OURS = ["--", ":/", ...LEDGERS.map((l) => `:(exclude,top)${l}`)]; // everything but the ledgers
const MAX_ROUNDS = 3;
const MAX_NOTES = 3;
const MAX_BODY_LINES = 60;
const SEVERITY = ["BLOCKER", "UNPROVEN-HIGH", "SHOULD-FIX", "NOTE"];
const BLOCKS = new Set(["BLOCKER", "UNPROVEN-HIGH"]);
const STATUS = ["fixed", "disproved", "accepted"];
const DEPTH = ["low", "medium", "high", "highest"];

const text = (v, min = 1) => typeof v === "string" && v.trim().length >= min;
const isAncestor = (cwd, a, b) => {
  try {
    git(cwd, ["merge-base", "--is-ancestor", "--end-of-options", a, b]);
    return true;
  } catch {
    return false;
  }
};
/** "Ann <ann@example.org>" as a name and an address, in lower case. */
const person = (who) => [who.replace(/<[^>]*>/, ""), /<([^>]*)>/.exec(who)?.[1] || ""].map((p) => p.trim().toLowerCase()).filter(Boolean);
/** Did a person decide anything in this merge? Git makes it again by itself and shows what differs. */
function mergeHasEdits(cwd, id, parents) {
  const show = (how) => git(cwd, ["-c", "log.showSignature=false", "show", how, "--no-ext-diff", "--format=", id, ...OURS]).trim() !== "";
  if (parents.split(" ").length > 2) return show("--cc");
  try {
    return show("--remerge-diff");
  } catch {
    return show("--cc"); // before git 2.35: also says yes when both sides changed lines close together
  }
}
/** Who wrote the change, and where. Merging the target in is not writing, unless the merge has edits of its own. */
function authorsOf(cwd, base) {
  const list = (...which) => git(cwd, ["-c", "log.showSignature=false", "log", "--format=%H%x1f%P%x1f%an <%ae>%x1f%(trailers:key=Co-authored-by,valueonly,unfold,separator=%x1e)", ...which]).split("\n").filter(Boolean).map((l) => l.split("\x1f"));
  const range = `${base.commit}..HEAD`;
  // Given paths, git leaves out a merge that took one side whole, so merges are listed without them.
  const commits = [...list("--no-merges", "--full-history", range, ...OURS), ...list("--merges", range)];
  return commits.flatMap(([id, parents, who, helpers]) => {
    if (parents.includes(" ") && !mergeHasEdits(cwd, id, parents)) return [];
    return [who, ...helpers.split("\x1e").filter(Boolean)].map((w, i) => ({ names: person(w), where: `${i ? "a co-author" : "the author"} of ${id.slice(0, 7)}` }));
  });
}
/** Every name in `by`, which may list several readers. "Model, fresh context" is one name. */
const readers = (by) => [by, ...by.split(/\s*(?:,(?!\s*fresh context\b)|;|&|\band\b)\s*/i)].flatMap(person);
/** Names are taken on trust, but the plainest ways of approving your own work are refused. Says why, or nothing. */
function notOutside(by, authors) {
  if (!text(by, 2)) return "nobody is named";
  if (readers(by).some((p) => ["me", "myself", "self", "author", "the author"].includes(p))) return `"${by}" names nobody`;
  const wrote = authors.find((a) => readers(by).some((p) => a.names.includes(p)));
  const again = wrote?.where.startsWith("a co-author") ? `. A fresh context of the same model signs as "<model>, fresh context"` : "";
  return wrote ? `${by} is ${wrote.where}, so someone else must review${again}` : "";
}
const outsider = (by, authors) => !notOutside(by, authors);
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

function ledgerOn(cwd, commit) {
  try {
    return git(cwd, ["show", `${commit}:${LEDGER}`]).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function append(cwd, events) {
  const path = join(cwd, LEDGER);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

/**
 * The state of one change, folded from the ledger. Every event names its round by a random
 * token, so two reviews made side by side stay two reviews after a merge.
 */
export function fold(events, change) {
  const rounds = new Map();
  const findings = new Map();
  for (const e of events.filter((x) => x.change === change)) {
    if (e.type === "round") rounds.set(e.round, { ...e, verdict: null });
    else if (e.type === "verdict" && rounds.has(e.round)) Object.assign(rounds.get(e.round), { verdict: e.verdict, decided: e.at, by: e.by, reader: [e.model, e.depth].filter(Boolean).join(", ") });
    else if (e.type === "abandoned" && rounds.has(e.round)) rounds.get(e.round).abandoned = true;
    else if (e.type === "finding") findings.set(e.id, { ...e, answer: null });
    else if (e.type === "answer" && findings.has(e.id)) findings.get(e.id).answer = e;
  }
  // A round dropped in one clone may have got its verdict in another. Then it counts.
  const order = [...rounds.values()].filter((r) => r.verdict || !r.abandoned).sort((a, b) => a.at.localeCompare(b.at));
  const rejected = order.filter((r) => r.verdict === "CHANGES").map((r) => r.decided).sort().at(-1) || "";
  const all = [...findings.values()];
  const byClass = new Map();
  for (const f of all.filter((x) => x.origin !== "pre-existing")) byClass.set(f.class, new Set([...(byClass.get(f.class) || []), f.round]));
  return {
    rounds: order, findings: all, last: order.at(-1) || null,
    // Only an approval that began after the last rejection can have checked its answers.
    approvals: order.filter((r) => r.verdict === "APPROVE" && r.at > rejected), unfinished: order.filter((r) => !r.verdict),
    open: all.filter((f) => !f.answer && f.origin !== "pre-existing" && f.severity !== "NOTE"),
    older: all.filter((f) => f.origin === "pre-existing" && BLOCKS.has(f.severity)),
    premise: [...byClass].filter(([, r]) => r.size > 1).map(([c]) => c),
  };
}

/** Finding classes met in two or more changes that no rule in gate.json covers yet. */
export function promotable(events, ruleIds) {
  const changes = new Map();
  const encoded = events.filter((e) => e.type === "encoded").map((e) => e.class);
  for (const e of events) if (e.type === "finding" && e.origin !== "pre-existing") changes.set(e.class, new Set([...(changes.get(e.class) || []), e.change]));
  return [...changes].filter(([c, set]) => set.size > 1 && !ruleIds.includes(c) && !encoded.includes(c)).map(([c]) => c);
}

const only = (object, keys, where) => {
  for (const key of Object.keys(object)) if (!keys.includes(key)) throw bad("bad_record", `${where}: unknown key "${key}"`);
};

function checkFinding(cwd, f, i, state, base) {
  const where = `finding ${i + 1}`;
  const refuse = (why) => {
    throw bad("bad_record", `${where}: ${why}`);
  };
  only(f, ["class", "severity", "origin", "path", "line", "claim", "proof"], where);
  if (![undefined, "introduced", "pre-existing"].includes(f.origin)) refuse("origin must be introduced or pre-existing");
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(f.class || "")) refuse("class must be a short slug such as empty-input");
  if (!SEVERITY.includes(f.severity)) refuse(`severity must be one of ${SEVERITY.join(", ")}`);
  if (!text(f.path) || !text(f.claim, 10)) refuse("needs a path and a claim of what goes wrong");
  if (f.severity === "BLOCKER") {
    const p = f.proof || {};
    const ran = text(p.command) && Number.isInteger(p.exit_code) && text(p.observed);
    if (!ran && !text(p.trace, 20)) refuse("a BLOCKER needs proof: {command, exit_code, observed}, or a code-path trace; otherwise use UNPROVEN-HIGH");
  }
  if (f.origin === "pre-existing") {
    try {
      git(cwd, ["cat-file", "-e", `${base.commit}:${f.path}`]);
    } catch {
      refuse(`${f.path} is not on the base, so this fault cannot be older than the change`);
    }
  }
  // Raising an answered finding again is how a reviewer says the answer did not hold.
  const old = state.findings.filter((x) => same(x, f)).at(-1);
  if (old && state.open.includes(old)) refuse(`already raised as ${old.id} and still open`);
  return old?.id;
}

function checkAnswer(cwd, a, state, author, tree) {
  only(a, ["id", "status", "evidence", "by"], `answer ${a.id}`);
  const f = state.findings.find((x) => x.id === a.id);
  const refuse = (why) => {
    throw bad("bad_record", `answer ${a.id}: ${why}`);
  };
  if (!f) refuse("no such finding");
  if (!STATUS.includes(a.status)) refuse(`status must be one of ${STATUS.join(", ")}`);
  if (!text(a.evidence, a.status === "fixed" ? 1 : 7)) refuse("needs evidence");
  if (a.status === "fixed") {
    if (!isAncestor(cwd, a.evidence, "HEAD")) refuse(`${a.evidence} is not a commit on this branch`);
    const commit = git(cwd, ["rev-parse", "--verify", `${a.evidence}^{commit}`]).trim();
    if (f.head && isAncestor(cwd, commit, f.head)) refuse(`${a.evidence} was made before this finding, so it cannot be the fix`);
    if (f.tree && tree === f.tree) refuse("the code has not changed since this finding was raised");
    const parents = git(cwd, ["-c", "log.showSignature=false", "log", "-1", "--format=%P", commit]).trim();
    const edits = parents.includes(" ") ? mergeHasEdits(cwd, commit, parents) : git(cwd, ["diff-tree", "-r", "--root", "--no-commit-id", "--name-only", commit, ...OURS]).trim() !== "";
    if (!edits) refuse(`${a.evidence} changes no code of its own; name the commit that does`);
    a.evidence = commit;
  } else if ((BLOCKS.has(f.severity) || a.status === "accepted") && !outsider(a.by, author)) {
    refuse(`needs \`by\`, someone other than the author: ${notOutside(a.by, author)}`);
  }
}

function checkBody(raw, lastRun, tree, base) {
  const body = raw.replace(/\r\n/g, "\n");
  const problems = [];
  const sections = new Map(body.split(/^## /m).slice(1).map((s) => [s.split("\n")[0].trim(), s.split("\n").slice(1).join("\n").replace(/<!--[\s\S]*?-->/g, "").trim()]));
  for (const name of ["Why", "What changed", "Decisions", "Verification"]) if (!sections.get(name)) problems.push(`the "${name}" section is missing or empty`);
  if (body.trim().split("\n").length > MAX_BODY_LINES) problems.push(`longer than ${MAX_BODY_LINES} lines`);
  const proof = (sections.get("Verification") || "").split("\n").filter((l) => l.trim());
  const line = proof.find((l) => l.includes("gate: "));
  if (line && !proof.some((l) => l !== line && !/^`{3}/.test(l.trim()))) problems.push("Verification also needs real use: what you ran and what it showed, or NOT RUN and why");
  if (!line || !line.includes("gate: PASS") || !line.includes(`tree=${tree.slice(0, 12)}`) || !line.includes(`@${base.commit.slice(0, 7)} `)) {
    problems.push(`Verification must hold the gate's last line for this exact tree:\n    ${lastRun ? summaryLine(lastRun) : "(run the gate first)"}`);
  }
  const decisions = (sections.get("Decisions") || "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (decisions.length && !/^none\.?$/i.test(decisions.join(" "))) {
    // Outer pipes are optional in Markdown, and a pipe inside a cell is written \\|.
    const cells = (l) => l.replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
    const [header, rule, ...rows] = decisions;
    const at = cells(header).findIndex((c) => /^answer/i.test(c));
    if (!rule || !/^[\s|:-]+$/.test(rule) || !rule.includes("-") || at < 0) problems.push('Decisions is not a table with an "Answer" column, nor the word "None"');
    else if (!rows.length) problems.push('the Decisions table has no rows; list each decision, or write "None"');
    else for (const row of rows) if (!cells(row)[at]) problems.push(`nobody has answered: ${cells(row).slice(0, at).filter(Boolean)[0] || row}`);
  }
  return problems;
}

export async function reviewMain(args) {
  const cwd = topOf(args.cwd);
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const name = branch === "HEAD" ? process.env.GITHUB_HEAD_REF || "" : branch;
  if (!name) throw bad("no_branch", "a review belongs to a branch; check one out first");
  const base = resolveBase(cwd, args.base);
  // A name may be used again. What the base's own ledger already holds belongs to work that landed.
  const landed = new Set(ledgerOn(cwd, base.commit).map((e) => JSON.stringify(e)));
  const events = load(cwd).filter((e) => !(e.change === name && landed.has(JSON.stringify(e))));
  const change = name;
  const author = authorsOf(cwd, base);
  // A round read from a later point than this base left out what lies between.
  const covers = (r) => isAncestor(cwd, r.base, base.commit);
  // After a rebase or a squash, a fresh clone does not hold the old commits.
  const here = (commit) => isAncestor(cwd, commit, commit);
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  const tree = treeId(cwd);
  const readInput = (path) => readFileSync(path === "-" ? 0 : path, "utf8");
  const lastRun = existsSync(lastRunPath(cwd)) ? JSON.parse(readFileSync(lastRunPath(cwd), "utf8")) : null;
  let state = fold(events, change);

  const say = (verdict, reason, lines = []) => {
    for (const line of lines) console.log(`  ${line}`);
    console.log(`review: ${reason === "round_started" ? "OPEN" : verdict} (${reason}) change=${change} round=${state.rounds.length} head=${head.slice(0, 12)} tree=${tree.slice(0, 12)}`);
    return EXIT[verdict];
  };
  const list = (findings) => findings.map((f) => `${f.id} ${f.severity} [${f.class}] ${f.path}${f.line ? `:${f.line}` : ""} ${f.claim}${f.reopens ? ` (reopens ${f.reopens})` : ""}`);
  const hints = () => {
    const config = join(cwd, ".entropy/gate.json");
    const ids = existsSync(config) ? (JSON.parse(readFileSync(config, "utf8")).rules || []).map((r) => r.id) : [];
    return [
      ...state.premise.map((c) => `PREMISE "${c}" came back in a later round. Stop patching cases: name the assumption they share, then reverse the default or replace the part.`),
      ...promotable([...load(cwd)], ids).map((c) => `PROMOTE "${c}" was found in two or more changes and no rule covers it. Hand it to prune.`),
    ];
  };

  if (args.start) {
    if (base.commit === head) return say("ERROR", "nothing_to_review", [`HEAD and ${base.ref} are the same commit.`]);
    const loose = git(cwd, ["status", "--porcelain", "--", ":/", `:(exclude,top)${LEDGER}`]).split("\n").filter(Boolean);
    if (loose.length) return say("ERROR", "uncommitted", ["A review reads commits, so this would go unread. Commit it, or ignore it if it is not part of the change:", ...loose.slice(0, 5), ...(loose.length > 5 ? [`and ${loose.length - 5} more`] : [])]);
    if (state.unfinished.some((r) => r.tree === tree)) return say("ERROR", "round_open", ["Record the open round first."]);
    if (state.open.length) return say("FAIL", "open_findings", ["Answer these before another round:", ...list(state.open)]);
    if (!lastRun || lastRun.verdict !== "PASS" || lastRun.tree !== tree || lastRun.base !== base.commit) return say("ERROR", "gate_stale", [`No passing gate run covers this exact tree against ${base.ref}. Run the gate, then start.`]);
    // Code landed while a round was open. Those rounds are dropped, and this one reads what they should have.
    const kept = state.rounds.filter((r) => r.verdict);
    const number = kept.length + 1;
    const bar = args.bar || state.last?.bar;
    if (!text(bar, 20)) return say("ERROR", "no_bar", ['Say what would block this change: --bar "Blocks: ..."']);
    if (number > MAX_ROUNDS && !text(args.owner)) {
      return say("FAIL", "round_limit", [`${MAX_ROUNDS} rounds did not settle this, so the approach is probably wrong.`, 'Ask the owner: one more round, accept as it is, or rethink. Pass their exact words with --owner "...".']);
    }
    const read = kept.filter((r) => covers(r) && here(r.head)).at(-1);
    const from = read ? read.head : base.commit;
    const round = randomBytes(2).toString("hex");
    const started = [...state.unfinished.map((r) => ({ type: "abandoned", change, round: r.round })), { type: "round", change, round, head, tree, from, base: base.commit, bar, ...(args.owner ? { owner: args.owner } : {}), at: new Date().toISOString() }];
    append(cwd, started);
    events.push(...started);
    state = fold(events, change);
    return say("PASS", "round_started", [
      `round ${number}. Bar: ${bar}`,
      `Read ${from.slice(0, 7)}..${head.slice(0, 7)}${read ? " only; earlier code was already reviewed" : ""}: git diff ${from.slice(0, 7)}..${head.slice(0, 7)}`,
      ...(state.findings.length ? ["Check that each answer holds. If one does not, raise the same finding again:", ...state.findings.map((f) => `${f.id} ${f.answer ? `${f.answer.status} (${f.answer.evidence}${f.answer.status === "fixed" && !here(f.answer.evidence) ? ", a commit that is not here, so read the code as it is now" : ""})` : "not blocking"}: [${f.class}] ${f.path} ${f.claim}`)] : []),
      ...hints(),
    ]);
  }

  if (args.record) {
    const input = JSON.parse(readInput(args.record));
    only(input, ["verdict", "by", "model", "depth", "checked", "findings", "answers", "encoded"], "record");
    const findings = input.findings || [];
    const out = [];
    for (const a of input.answers || []) {
      checkAnswer(cwd, a, state, author, tree);
      out.push({ type: "answer", change, id: a.id, status: a.status, evidence: a.evidence, ...(a.by ? { by: a.by } : {}), head });
    }
    if (input.verdict || findings.length) {
      const round = state.unfinished.find((r) => r.tree === tree) || state.unfinished[0];
      if (!round) throw bad("no_round", "start a round before recording a verdict");
      if (round.tree !== tree) throw bad("stale_review", "the tree changed after this round started. If you saved the findings file inside the repository, move it out or pipe it in with --record -. Otherwise run the gate and start again");
      if (!["APPROVE", "CHANGES"].includes(input.verdict)) throw bad("bad_record", "verdict must be APPROVE or CHANGES");
      if (!outsider(input.by, author)) throw bad("bad_record", `a verdict needs \`by\`: who reviewed, and not the author of the change: ${notOutside(input.by, author)}`);
      if (input.depth !== undefined && !DEPTH.includes(input.depth)) throw bad("bad_record", `depth must be one of ${DEPTH.join(", ")}`);
      if (!text(input.checked, 20)) throw bad("bad_record", "a verdict needs `checked`: what was read and what was run");
      if (input.verdict === "CHANGES" && !findings.length) throw bad("bad_record", "CHANGES needs findings that say what must change");
      const reopens = findings.map((f, i) => checkFinding(cwd, f, i, state, base));
      if (findings.filter((f) => f.severity === "NOTE").length > MAX_NOTES) throw bad("bad_record", `at most ${MAX_NOTES} NOTEs; keep the ones that matter`);
      const blocking = findings.filter((f) => f.origin !== "pre-existing" && BLOCKS.has(f.severity));
      if (input.verdict === "APPROVE" && blocking.length) throw bad("bad_record", "cannot APPROVE with a BLOCKER or UNPROVEN-HIGH open");
      findings.forEach((f, i) => out.push({ type: "finding", change, round: round.round, id: `${round.round}-${i + 1}`, class: f.class, severity: f.severity, origin: f.origin || "introduced", path: f.path, line: f.line, claim: f.claim, proof: f.proof, reopens: reopens[i], head: round.head, tree: round.tree }));
      out.push({ type: "verdict", change, round: round.round, verdict: input.verdict, by: input.by, ...(input.model ? { model: input.model } : {}), ...(input.depth ? { depth: input.depth } : {}), checked: input.checked, at: new Date().toISOString() });
      // One verdict covers this code. A round opened beside it in another clone counts once it gets its own.
      out.push(...state.unfinished.filter((r) => r !== round).map((r) => ({ type: "abandoned", change, round: r.round })));
    }
    for (const e of input.encoded || []) {
      if (!text(e.class) || !text(e.held_by) || !existsSync(join(cwd, e.held_by))) throw bad("bad_record", "encoded needs a class and `held_by`: the file that now prevents it");
      out.push({ type: "encoded", class: e.class, held_by: e.held_by });
    }
    if (!out.length) throw bad("bad_record", "nothing to record");
    append(cwd, out);
    events.push(...out);
    state = fold(events, change);
    const count = (type) => out.filter((e) => e.type === type).length;
    console.log(`  Recorded ${["answer", "finding", "verdict", "encoded"].filter(count).map((t) => `${count(t)} ${t}${count(t) > 1 && t !== "encoded" ? "s" : ""}`).join(", ")}.`);
  }

  const { last, open, unfinished } = state;
  const older = state.older.length ? ["Older than this change, so it does not block. Someone should still know:", ...list(state.older)] : [];
  if (!last) return say("ERROR", "not_reviewed", ["No review covers this change. Silence is not approval."]);
  if (open.length) return say("FAIL", "open_findings", [...list(open), ...older, ...hints()]);
  if (unfinished.length) return say("ERROR", "round_open", ["A round was started and no verdict recorded.", ...hints()]);
  if (!covers(last)) return say("ERROR", "other_base", [`The last round was read from ${last.base.slice(0, 7)}, not from ${base.ref} (${base.commit.slice(0, 7)}), so part of this change went unread. Start a round against ${base.ref}.`]);
  if (last.tree !== tree) return say("ERROR", "stale_review", [`The last round covered ${last.head.slice(0, 7)}; the code has changed since. Run the gate and start another round.`, ...hints()]);
  const approval = state.approvals.findLast((r) => r.tree === tree && covers(r) && outsider(r.by, author));
  if (!approval) return say("FAIL", "changes_requested", ["Every finding is answered. Start another round to have the answers checked.", ...older, ...hints()]);
  if (args.body) {
    const problems = checkBody(readInput(args.body), lastRun, tree, base);
    if (problems.length) return say("FAIL", "pr_body", problems);
  }
  return say("PASS", "approved", [`Approved by ${approval.by}${approval.reader ? ` (${approval.reader})` : ""}.`, ...older, ...hints()]);
}
