import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promotable } from "../scripts/review.mjs";
import { git, REPO_ROOT, runNode, tmpDir, write } from "./helpers.mjs";

const GATE = join(REPO_ROOT, "scripts/gate.mjs");
const BAR = "Blocks: a wrong total, or a crash on an empty cart.";

function repo() {
  const dir = tmpDir("rv-");
  write(dir, "package.json", JSON.stringify({ type: "module", scripts: { test: "node --test a.test.mjs" } }));
  write(dir, "a.test.mjs", 'import { it } from "node:test";\nit("a", () => {});\n');
  write(dir, "src.mjs", "export const a = 1;\n");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  git(dir, ["config", "user.name", "Entropy Test"]);
  runNode([GATE, "init", "--cwd", dir]);
  save(dir, "base");
  git(dir, ["switch", "-c", "work"]);
  edit(dir, 2);
  return dir;
}
function save(dir, message) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]).trim();
}
const edit = (dir, n) => (write(dir, "src.mjs", `export const a = ${n};\n`), save(dir, `Set a to ${n}`));
const run = (dir, ...args) => {
  const r = runNode([GATE, ...args, "--cwd", dir]);
  return { code: r.code, text: r.stdout + r.stderr };
};
const green = (dir) => assert.equal(run(dir, "run").code, 0);
const start = (dir, ...more) => run(dir, "review", "--start", ...more);
const CHECKED = { by: "fresh reader", checked: "Read src.mjs and its caller, ran node src.mjs with an empty cart" };
function record(dir, input) {
  const body = input.verdict ? { ...CHECKED, ...input } : input;
  const file = join(tmpDir("rec-"), "r.json");
  write(join(file, ".."), "r.json", JSON.stringify(body));
  return run(dir, "review", "--record", file);
}
/** The id the program gave the n-th finding it just printed. */
const idIn = (text, n = 0) => [...text.matchAll(/\b([0-9a-f]{4}-\d+) (?:BLOCKER|UNPROVEN-HIGH|SHOULD-FIX)/g)][n]?.[1];
const blocker = (extra = {}) => ({
  class: "empty-input", severity: "BLOCKER", path: "src.mjs", line: 1, claim: "An empty cart gives the wrong total",
  proof: { command: "node src.mjs", exit_code: 1, observed: "NaN" }, ...extra,
});
const firstRound = (dir) => {
  green(dir);
  assert.equal(start(dir, "--bar", BAR).code, 0);
};

describe("a review starts from evidence and a written bar", () => {
  it("needs a passing gate for this exact tree", () => {
    const dir = repo();
    assert.match(start(dir, "--bar", BAR).text, /gate_stale/);
    green(dir);
    edit(dir, 3);
    const stale = start(dir, "--bar", BAR);
    assert.equal(stale.code, 2);
    assert.match(stale.text, /gate_stale/);
  });

  it("needs to know what would block this change", () => {
    const dir = repo();
    green(dir);
    assert.match(start(dir).text, /no_bar/);
    const ok = start(dir, "--bar", BAR);
    assert.equal(ok.code, 0, ok.text);
    assert.match(ok.text, /round 1/);
  });

  it("reports not_reviewed, never a pass, when nobody reviewed", () => {
    const r = run(repo(), "review");
    assert.equal(r.code, 2);
    assert.match(r.text, /not_reviewed/);
  });
});

describe("findings are data", () => {
  it("refuses a blocker without proof, a fourth note and a contradicting approval", () => {
    const dir = repo();
    firstRound(dir);
    assert.match(record(dir, { verdict: "CHANGES", findings: [blocker({ proof: undefined })] }).text, /proof/);
    const note = (n) => blocker({ severity: "NOTE", proof: undefined, claim: `Small thing number ${n}` });
    assert.match(record(dir, { verdict: "APPROVE", findings: [1, 2, 3, 4].map(note) }).text, /at most 3/);
    assert.match(record(dir, { verdict: "APPROVE", findings: [blocker()] }).text, /APPROVE/);
    assert.equal(run(dir, "review").code, 2, "a refused record must leave the round open");
  });

  it("does not let a fault that was already on the base block", () => {
    const dir = repo();
    firstRound(dir);
    const r = record(dir, { verdict: "APPROVE", findings: [blocker({ origin: "pre-existing" })] });
    assert.equal(r.code, 0, r.text);
    assert.equal(run(dir, "review").code, 0);
  });
});

describe("the loop converges", () => {
  it("fix, answer, re-read only what changed, approve", () => {
    const dir = repo();
    firstRound(dir);
    const one = record(dir, { verdict: "CHANGES", findings: [blocker()] });
    assert.equal(one.code, 1, one.text);
    const id = idIn(one.text);
    assert.ok(id, one.text);
    assert.match(start(dir).text, /open_findings/);

    const reviewed = git(dir, ["rev-parse", "HEAD"]).trim();
    const fix = edit(dir, 5);
    const fixed = (evidence) => record(dir, { answers: [{ id, status: "fixed", evidence }] });
    assert.match(fixed("abc1234").text, /not a commit/);
    for (const old of [reviewed, "main"]) assert.match(fixed(old).text, /before this finding/, "an old commit cannot be the fix");
    assert.equal(fixed(fix).code, 2, "changed since the review");
    green(dir);
    const two = start(dir);
    assert.equal(two.code, 0, two.text);
    assert.match(two.text, new RegExp(`${reviewed.slice(0, 7)}\\.\\.`));
    assert.match(two.text, new RegExp(`check that each answer holds.*${id} fixed`, "is"));
    assert.equal(record(dir, { verdict: "APPROVE", findings: [] }).code, 0);
    assert.equal(run(dir, "review").code, 0);

    edit(dir, 6);
    const after = run(dir, "review");
    assert.equal(after.code, 2);
    assert.match(after.text, /stale_review/);
  });

  it("reopens a finding whose fix did not work", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    assert.match(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text, /start a round/);
    record(dir, { answers: [{ id, status: "fixed", evidence: edit(dir, 5) }] });
    green(dir);
    start(dir);
    const again = record(dir, { verdict: "CHANGES", findings: [blocker()] });
    assert.equal(again.code, 1, again.text);
    assert.match(again.text, new RegExp(`reopens ${id}`));
    assert.match(again.text, /PREMISE/);
  });

  it("names the shared premise when one class returns, and stops for the owner after three rounds", () => {
    const dir = repo();
    let bar = ["--bar", BAR];
    for (let round = 1; round <= 3; round++) {
      green(dir);
      const s = start(dir, ...bar);
      assert.equal(s.code, 0, s.text);
      bar = [];
      const r = record(dir, { verdict: "CHANGES", findings: [blocker({ claim: `Wrong total, variant ${round}` })] });
      if (round === 2) assert.match(r.text, /PREMISE.*empty-input/s);
      record(dir, { answers: [{ id: idIn(r.text), status: "fixed", evidence: edit(dir, 10 + round) }] });
    }
    green(dir);
    const stop = start(dir);
    assert.equal(stop.code, 1, stop.text);
    assert.match(stop.text, /round_limit/);
    const go = start(dir, "--owner", "one more round, then merge");
    assert.equal(go.code, 0, go.text);
    assert.match(readFileSync(join(dir, ".entropy/review.jsonl"), "utf8"), /one more round, then merge/);
  });

  it("does not let the author wave away a blocker alone", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    const answer = { id, status: "disproved", evidence: "Ran it with an empty cart and got 0" };
    for (const by of [undefined, "me", "the author", "Entropy Test", "dev@example.test"]) assert.match(record(dir, { answers: [{ ...answer, by }] }).text, /by/, String(by));
    const answered = record(dir, { answers: [{ ...answer, by: "reviewer" }] });
    assert.equal(answered.code, 1, "answered is not approved");
    assert.match(answered.text, /changes_requested/);
  });

  it("hands a class seen in two changes to prune", () => {
    const dir = repo();
    for (const branch of ["work", "second"]) {
      if (branch !== "work") {
        git(dir, ["switch", "-c", branch]);
        edit(dir, 50);
      }
      firstRound(dir);
      const r = record(dir, { verdict: "CHANGES", findings: [blocker()] });
      assert.equal(/PROMOTE.*empty-input/s.test(r.text), branch === "second", r.text);
      record(dir, { answers: [{ id: idIn(r.text), status: "disproved", evidence: "Ran it, the total is 0", by: "reviewer" }] });
      save(dir, "ledger");
    }
  });
});

describe("nothing slips between the rounds", () => {
  it("rejects a rejection that says nothing, and a misspelled record", () => {
    const dir = repo();
    firstRound(dir);
    assert.match(record(dir, { verdict: "CHANGES", findings: [] }).text, /what must change/);
    assert.match(record(dir, { verdict: "APPROVE", finding: [blocker()] }).text, /unknown.*finding/);
    assert.match(record(dir, { verdict: "CHANGES", findings: [{ ...blocker(), severty: "NOTE" }] }).text, /unknown.*severty/);
    assert.equal(record(dir, { verdict: "CHANGES", findings: [blocker({ severity: "NOTE", proof: undefined })] }).code, 1, "a rejection is never exit 0");
  });

  it("goes on when a commit lands in an open round, without skipping what that round had to read", () => {
    const dir = repo();
    firstRound(dir);
    edit(dir, 8);
    assert.match(record(dir, { verdict: "APPROVE", findings: [] }).text, /stale_review/);
    green(dir);
    const again = start(dir);
    assert.equal(again.code, 0, again.text);
    assert.match(again.text, /round 1\b/, "an abandoned round is not counted");
    assert.match(again.text, new RegExp(`Read ${git(dir, ["rev-parse", "main"]).slice(0, 7)}\\.\\.`));
    assert.equal(record(dir, { verdict: "APPROVE", findings: [] }).code, 0);
  });

  it("keeps both of two reviews made side by side", () => {
    const dir = repo();
    const ledger = join(dir, ".entropy/review.jsonl");
    firstRound(dir);
    record(dir, { verdict: "CHANGES", findings: [blocker()] });
    const mine = readFileSync(ledger, "utf8");
    unlinkSync(ledger);
    firstRound(dir);
    record(dir, { verdict: "APPROVE", findings: [blocker({ severity: "NOTE", proof: undefined, class: "naming", claim: "A clearer name would help here" })] });
    const theirs = readFileSync(ledger, "utf8");
    for (const both of [mine + theirs, theirs + mine]) {
      writeFileSync(ledger, both);
      const r = run(dir, "review");
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /BLOCKER \[empty-input\]/);
    }
  });

  it("uses a gate run only if it compared with the same base", () => {
    const dir = repo();
    edit(dir, 3);
    assert.equal(run(dir, "run", "--base", "HEAD~1").code, 0);
    assert.match(start(dir, "--bar", BAR).text, /gate_stale/);
  });

  it("checks that a fault called older really is, and still shows it", () => {
    const dir = repo();
    write(dir, "new.mjs", "export const n = NaN;\n");
    save(dir, "new file");
    firstRound(dir);
    assert.match(record(dir, { verdict: "APPROVE", findings: [blocker({ path: "new.mjs", origin: "pre-existing" })] }).text, /not on the base/);
    const r = record(dir, { verdict: "APPROVE", findings: [blocker({ origin: "pre-existing" })] });
    assert.match(r.text, /older than this change.*empty-input/is);
  });
});

describe("the ledger survives ordinary git work", () => {
  const as = (dir, name, message) => (git(dir, ["add", "-A"]), git(dir, ["-c", `user.name=${name}`, "-c", `user.email=${name}@example.test`, "commit", "-m", message]));
  it("knows every author of the change, whoever commits the ledger", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    as(dir, "Rita", "ledger");
    const answer = (by) => record(dir, { answers: [{ id, status: "disproved", evidence: "Ran it, the total is 0", by }] }).text;
    assert.match(answer("Entropy Test"), /someone other than the author/);
    assert.doesNotMatch(answer("Rita"), /someone other than the author/);
  });

  it("counts an approval only against the base it was read from", () => {
    const dir = repo();
    git(dir, ["switch", "-c", "part-b"]);
    write(dir, "b.mjs", "export const b = 1;\n");
    as(dir, "Bob", "part b");
    assert.equal(run(dir, "run", "--base", "work").code, 0);
    assert.equal(start(dir, "--base", "work", "--bar", BAR).code, 0);
    const r = runNode([GATE, "review", "--base", "work", "--record", (() => { const d = tmpDir("rec-"); write(d, "r.json", JSON.stringify({ ...CHECKED, by: "Entropy Test", verdict: "APPROVE", findings: [] })); return join(d, "r.json"); })(), "--cwd", dir]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const whole = run(dir, "review", "--base", "main");
    assert.equal(whole.code, 2, whole.text);
    assert.match(whole.text, /other_base/);
    green(dir);
    assert.match(start(dir, "--base", "main", "--bar", BAR).text, new RegExp(`Read ${git(dir, ["rev-parse", "main"]).slice(0, 7)}\\.\\.`), "the part below was never read");
  });

  it("has nothing to review when the base is the branch itself", () => {
    const dir = repo();
    assert.equal(run(dir, "run", "--base", "HEAD").code, 0);
    assert.match(start(dir, "--base", "HEAD", "--bar", BAR).text, /nothing_to_review/);
  });

  it("knows an author in git's own form, and a co-author", () => {
    const dir = repo();
    write(dir, "c.mjs", "export const c = 1;\n");
    save(dir, "pair\n\nCo-authored-by: Cleo <cleo@example.test>");
    firstRound(dir);
    for (const by of ["Entropy Test <dev@example.test>", "Cleo", "cleo@example.test", "Cleo <other@example.test>"]) {
      assert.match(record(dir, { verdict: "APPROVE", findings: [], by }).text, /needs `by`/, by);
    }
    assert.equal(record(dir, { verdict: "APPROVE", findings: [], by: "Rita <rita@example.test>" }).code, 0);
  });

  it("does not take merging main, or the ledger, for writing the change", () => {
    const dir = repo();
    git(dir, ["switch", "-q", "main"]);
    write(dir, "other.mjs", "export const o = 1;\n");
    write(dir, "src.mjs", "export const a = 1;\n\n\n\n\n\n\nexport const z = 1;\n");
    save(dir, "main moves on");
    const merge = (name) => git(dir, ["-c", `user.name=${name}`, "-c", `user.email=${name}@example.test`, "merge", "-q", "--no-edit", "main"]);
    git(dir, ["switch", "-q", "work"]);
    write(dir, "src.mjs", "export const a = 2;\n");
    assert.throws(() => merge("Rita"), "both sides changed src.mjs");
    write(dir, "src.mjs", "export const a = 3;\n");
    as(dir, "Rita", "merge, solving a conflict");
    firstRound(dir);
    const refused = record(dir, { verdict: "APPROVE", findings: [], by: "Rita" }).text;
    assert.match(refused, new RegExp(`Rita.*${git(dir, ["rev-parse", "HEAD"]).slice(0, 7)}`), "solving a conflict is writing, and the message says where");
    git(dir, ["switch", "-q", "main"]);
    write(dir, "later.mjs", "export const l = 1;\n");
    save(dir, "main moves on again");
    git(dir, ["switch", "-q", "work"]);
    merge("Sam");
    firstRound(dir);
    const ok = record(dir, { verdict: "APPROVE", findings: [], by: "Sam" });
    assert.equal(ok.code, 0, ok.text);
  });

  it("tells a clean merge from an edit by what git itself would have made", () => {
    const merged = (mine, theirs, solve) => {
      const dir = repo();
      const lines = (a, c) => `export const a = ${a};\n// between\nexport const c = ${c};\n`;
      git(dir, ["switch", "-q", "main"]);
      write(dir, "near.mjs", lines(1, 1));
      save(dir, "near");
      git(dir, ["switch", "-q", "-C", "work"]);
      write(dir, "near.mjs", mine(lines));
      save(dir, "mine");
      git(dir, ["switch", "-q", "main"]);
      write(dir, "near.mjs", theirs(lines));
      save(dir, "theirs");
      git(dir, ["switch", "-q", "work"]);
      const as = ["-c", "user.name=Rita", "-c", "user.email=rita@example.test"];
      if (solve) {
        assert.throws(() => git(dir, [...as, "merge", "-q", "--no-edit", "main"]));
        git(dir, ["checkout", solve, "near.mjs"]);
        git(dir, ["add", "-A"]);
        git(dir, [...as, "commit", "-m", "solved"]);
      } else git(dir, [...as, "merge", "-q", "--no-edit", "main"]);
      firstRound(dir);
      return record(dir, { verdict: "APPROVE", findings: [], by: "Rita" });
    };
    const clean = merged((l) => l(2, 1), (l) => l(1, 2));
    assert.equal(clean.code, 0, `both sides changed lines close together: ${clean.text}`);
    for (const side of ["--ours", "--theirs"]) assert.match(merged((l) => l(2, 1), (l) => l(3, 1), side).text, /Rita is the author/, `keeping ${side} is a choice`);
  });

  it("takes a fix made while solving a merge conflict, but not a merge that git made alone", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    save(dir, "The ledger");
    const land = (path, text) => {
      git(dir, ["switch", "-q", "main"]);
      write(dir, path, text);
      save(dir, "main moves on");
      git(dir, ["switch", "-q", "work"]);
    };
    const answer = () => record(dir, { answers: [{ id, status: "fixed", evidence: "HEAD" }] }).text;
    land("other.mjs", "export const o = 1;\n");
    git(dir, ["merge", "-q", "--no-edit", "main"]);
    assert.match(answer(), /changes no code of its own/);
    land("src.mjs", "export const a = 7;\n");
    assert.throws(() => git(dir, ["merge", "-q", "--no-edit", "main"]));
    write(dir, "src.mjs", "export const a = 5;\n");
    save(dir, "Solve the conflict, and repair the total");
    assert.match(answer(), /recorded 1 answer/i);
  });

  it("says how a fresh context of the author's own model signs", () => {
    const dir = repo();
    write(dir, "c.mjs", "export const c = 1;\n");
    save(dir, "pair\n\nCo-authored-by: Cleo <cleo@example.test>");
    firstRound(dir);
    assert.match(record(dir, { verdict: "APPROVE", findings: [], by: "Cleo" }).text, /"<model>, fresh context"/);
    assert.doesNotMatch(record(dir, { verdict: "APPROVE", findings: [], by: "Entropy Test" }).text, /fresh context"/);
    for (const by of ["Rita, Entropy Test", "Rita and Cleo", "me, Rita"]) assert.match(record(dir, { verdict: "APPROVE", findings: [], by }).text, /needs `by`/, by);
    assert.equal(record(dir, { verdict: "APPROVE", findings: [], by: "Rita, Cleo, fresh context" }).code, 0);
  });

  it("calls code read only once a verdict was given on it", () => {
    const dir = repo();
    const ledger = join(dir, ".entropy/review.jsonl");
    firstRound(dir);
    const mine = readFileSync(ledger, "utf8");
    unlinkSync(ledger);
    firstRound(dir);
    writeFileSync(ledger, mine + readFileSync(ledger, "utf8")); // two clones, each with an open round
    edit(dir, 5);
    green(dir);
    const main = git(dir, ["rev-parse", "main"]).slice(0, 7);
    assert.match(start(dir).text, new RegExp(`Read ${main}\\.\\.`));
    assert.equal(record(dir, { verdict: "APPROVE", findings: [] }).code, 0, "one verdict is enough");
    // The same tree opened twice needs one verdict as well.
    const twice = repo();
    firstRound(twice);
    const one = readFileSync(join(twice, ".entropy/review.jsonl"), "utf8");
    writeFileSync(join(twice, ".entropy/review.jsonl"), one + one.replace(/"round":"[0-9a-f]{4}"/, '"round":"beef"'));
    assert.equal(record(twice, { verdict: "APPROVE", findings: [] }).code, 0);
  });

  it("names only commits that the reader has", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    const fix = edit(dir, 7);
    record(dir, { answers: [{ id, status: "fixed", evidence: fix }] });
    save(dir, "ledger");
    git(dir, ["reset", "-q", "--soft", "main"]);
    save(dir, "one commit");
    const clone = join(tmpDir("clone-"), "c");
    git(dir, ["clone", "-q", "--no-local", "--single-branch", "-b", "work", dir, clone]);
    git(clone, ["fetch", "-q", "origin", "main:main"]);
    green(clone);
    const text = start(clone).text;
    const range = /git diff (\S+)/.exec(text)[1];
    assert.ok(git(clone, ["diff", "--stat", range]).includes("src.mjs"), text);
    assert.match(text, /fixed \([0-9a-f]+, a commit that is not here/);
  });

  it("keeps an open blocker when the branch is squashed", () => {
    const dir = repo();
    firstRound(dir);
    record(dir, { verdict: "CHANGES", findings: [blocker()] });
    save(dir, "ledger");
    git(dir, ["reset", "--soft", "main"]);
    git(dir, ["commit", "-m", "squashed", "--date", "2031-01-01T00:00:00Z"]);
    const r = run(dir, "review");
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /open_findings/);
  });

  it("takes as a fix only a later commit that changes the code", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker({ severity: "SHOULD-FIX", proof: undefined })] }).text);
    const fixed = (evidence) => record(dir, { answers: [{ id, status: "fixed", evidence }] }).text;
    const ledgerOnly = save(dir, "ledger");
    assert.match(fixed(ledgerOnly), /has not changed/);
    edit(dir, 4);
    assert.match(fixed(ledgerOnly), /changes no code/);
    fixed("HEAD");
    assert.match(readFileSync(join(dir, ".entropy/review.jsonl"), "utf8"), new RegExp(`"evidence":"${git(dir, ["rev-parse", "HEAD"]).trim()}"`), "HEAD moves, so the hash is stored");
  });

  it("lets a later approval stand only if it came after the rejection", () => {
    const dir = repo();
    const ledger = join(dir, ".entropy/review.jsonl");
    firstRound(dir);
    const rejected = record(dir, { verdict: "CHANGES", findings: [blocker()] });
    const rita = readFileSync(ledger, "utf8");
    unlinkSync(ledger);
    firstRound(dir);
    record(dir, { verdict: "APPROVE", findings: [], by: "Bob" });
    writeFileSync(ledger, rita + readFileSync(ledger, "utf8").replace(/"at":"20\d\d-\d\d-\d\dT[\d:.]+Z"/g, `"at":"${rita.match(/"type":"round".*?"at":"([^"]+)"/)[1]}"`));
    const r = record(dir, { answers: [{ id: idIn(rejected.text), status: "disproved", evidence: "Ran it, the total is 0", by: "Olga" }] });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /changes_requested/);
  });

  it("can answer a finding whose round was dropped in another clone", () => {
    const dir = repo();
    const ledger = join(dir, ".entropy/review.jsonl");
    firstRound(dir);
    const before = readFileSync(ledger, "utf8");
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    const rita = readFileSync(ledger, "utf8").slice(before.length);
    writeFileSync(ledger, before);
    const fix = edit(dir, 6);
    green(dir);
    start(dir);
    writeFileSync(ledger, readFileSync(ledger, "utf8") + rita);
    const r = record(dir, { answers: [{ id, status: "fixed", evidence: fix }] });
    assert.doesNotMatch(r.text, /undefined|gate_broke/);
    assert.match(readFileSync(ledger, "utf8"), /"status":"fixed"/);
  });

  it("lets a note come back as a blocker once there is proof", () => {
    const dir = repo();
    firstRound(dir);
    record(dir, { verdict: "APPROVE", findings: [blocker({ severity: "NOTE", proof: undefined })] });
    edit(dir, 5);
    green(dir);
    start(dir);
    assert.match(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text, /reopens/);
  });
});

describe("an approval says who looked and at what", () => {
  it("refuses a bare verdict, the author's own, and a round on uncommitted work", () => {
    const dir = repo();
    write(dir, "src.mjs", "export const a = 9;\n");
    green(dir);
    assert.match(start(dir, "--bar", BAR).text, /uncommitted/);
    save(dir, "nine");
    firstRound(dir);
    const approve = (more) => record(dir, { verdict: "APPROVE", findings: [], ...more }).text;
    assert.match(approve({ by: undefined }), /by/);
    assert.match(approve({ by: "Entropy Test" }), /by/);
    assert.match(approve({ checked: "ok" }), /checked/);
    assert.match(approve({}), /PASS \(approved\)/);
  });

  it("says what it recorded, by which reader, and what is uncommitted", () => {
    const dir = repo();
    firstRound(dir);
    const id = idIn(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text);
    const fix = edit(dir, 7);
    assert.match(record(dir, { answers: [{ id, status: "fixed", evidence: fix }] }).text, /recorded 1 answer/i);
    green(dir);
    write(dir, "__pycache__/a.pyc", "x");
    assert.match(start(dir).text, /ignore it.*__pycache__/s);
    unlinkSync(join(dir, "__pycache__/a.pyc"));
    assert.equal(start(dir).code, 0);
    assert.match(record(dir, { verdict: "APPROVE", findings: [], model: "family-b", depth: "deep" }).text, /depth must be one of/);
    const ok = record(dir, { verdict: "APPROVE", findings: [], model: "family-b", depth: "high" });
    assert.equal(ok.code, 0, ok.text);
    assert.match(ok.text, /fresh reader \(family-b, high\)/);
  });

  it("prints PASS and exits 0 only when the tree is approved", () => {
    const dir = repo();
    green(dir);
    assert.match(start(dir, "--bar", BAR).text, /review: OPEN \(round_started\)/);
    assert.equal(run(dir, "review").code, 2);
  });

  it("starts afresh when a branch name is used again", () => {
    const dir = repo();
    firstRound(dir);
    record(dir, { verdict: "CHANGES", findings: [blocker()] });
    save(dir, "ledger");
    git(dir, ["switch", "main"]);
    git(dir, ["merge", "--squash", "work"]);
    save(dir, "Land work");
    git(dir, ["branch", "-D", "work"]);
    git(dir, ["switch", "-c", "work"]);
    write(dir, "src.mjs", "export const a = 77;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "user.name=Entropy Test", "commit", "-m", "again", "--date", "2030-01-01T00:00:00Z"]);
    green(dir);
    assert.match(start(dir, "--bar", BAR).text, /round 1/);
  });

  it("stops asking for a check once one is named, of any kind", () => {
    const events = ["a", "b"].map((change) => ({ type: "finding", change, class: "empty-input", origin: "introduced" }));
    assert.deepEqual(promotable(events, []), ["empty-input"]);
    assert.deepEqual(promotable(events, ["empty-input"]), []);
    assert.deepEqual(promotable([...events, { type: "encoded", class: "empty-input", held_by: "src/cart.ts" }], []), []);
  });
});

describe("the pull request text stands on its own", () => {
  it("needs the gate line for this tree and an answer to every decision", () => {
    const dir = repo();
    firstRound(dir);
    assert.equal(record(dir, { verdict: "APPROVE", findings: [] }).code, 0);
    const line = run(dir, "run").text.trim().split("\n").pop();
    const body = (verification, answer) =>
      `## Why\n\nTotals were wrong.\n\n## What changed\n\nsrc.mjs\n\n## Decisions\n\n| Question | Proposed | Answer |\n| --- | --- | --- |\n| Round up? | yes | ${answer} |\n\n## Verification\n\n${verification}\n`;
    const check = (text) => {
      const d = tmpDir("body-");
      write(d, "b.md", text);
      return run(dir, "review", "--body", join(d, "b.md"));
    };
    const real = `${line}\n\nRan node src.mjs with an empty cart: printed 0.`;
    assert.equal(check(body(real, "yes, owner")).code, 0, check(body(real, "yes, owner")).text);
    assert.match(check(body(line, "yes")).text, /real use/);
    assert.match(check(body("all green", "yes")).text, /Verification/);
    assert.match(check(body(real, "")).text, /Round up\?/);
    const table = (rows) => body(real, "yes").replace(/\| Question[\s\S]*?yes \|\n/, `${rows}\n`);
    for (const blank of [
      "Question | Proposed | Answer\n--- | --- | ---\nRound up? | yes |",
      "| Question | Proposed | Answer |\n| --- | --- | --- |\n| Use a \\| b? | yes | |",
      "  | Question | Proposed | Answer |\n  | --- | --- | --- |\n  | Round up? | yes | |",
      "- Round up? Yes, probably.",
      "| Question | Proposed | Answer, and by whom |\n| --- | --- | --- |",
      "| # | Question | Proposed | Answer |\n| --- | --- | --- | --- |\n| 1 | Round up? | yes | |",
    ]) assert.match(check(table(blank)).text, /nobody has answered|not a table|no rows/, blank);
    for (const fine of ["None", "None.", "| Question | Proposed | Answer |\n| --- | --- | --- |\n| Round up? | yes | yes, owner", "| Question | Proposed | Answer |\r\n| --- | --- | --- |\r\n| Use a \\| b? | yes | a, owner |"]) {
      assert.equal(check(table(fine)).code, 0, `${fine}\n${check(table(fine)).text}`);
    }
    assert.match(check(body(line, "yes").replace("## Why\n\nTotals were wrong.\n\n", "")).text, /Why/);
  });
});
