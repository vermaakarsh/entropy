import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
function record(dir, body) {
  const file = join(tmpDir("rec-"), "r.json");
  write(join(file, ".."), "r.json", JSON.stringify(body));
  return run(dir, "review", "--record", file);
}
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
    assert.match(one.text, /r1-1/);
    assert.match(start(dir).text, /open_findings/);

    const reviewed = git(dir, ["rev-parse", "HEAD"]).trim();
    const fix = edit(dir, 5);
    assert.match(record(dir, { answers: [{ id: "r1-1", status: "fixed", evidence: "abc1234" }] }).text, /not a commit/);
    assert.equal(record(dir, { answers: [{ id: "r1-1", status: "fixed", evidence: fix }] }).code, 2, "changed since the review");
    green(dir);
    const two = start(dir);
    assert.equal(two.code, 0, two.text);
    assert.match(two.text, new RegExp(`${reviewed.slice(0, 7)}\\.\\.`));
    assert.match(two.text, /do not repeat/i);
    assert.match(record(dir, { verdict: "CHANGES", findings: [blocker()] }).text, /already raised as r1-1/);
    assert.equal(record(dir, { verdict: "APPROVE", findings: [] }).code, 0);
    assert.equal(run(dir, "review").code, 0);

    edit(dir, 6);
    const after = run(dir, "review");
    assert.equal(after.code, 2);
    assert.match(after.text, /stale_review/);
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
      record(dir, { answers: [{ id: `r${round}-1`, status: "fixed", evidence: edit(dir, 10 + round) }] });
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
    record(dir, { verdict: "CHANGES", findings: [blocker()] });
    const answer = { id: "r1-1", status: "disproved", evidence: "Ran it with an empty cart and got 0" };
    assert.match(record(dir, { answers: [answer] }).text, /by/);
    assert.equal(record(dir, { answers: [{ ...answer, by: "reviewer" }] }).code, 0);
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
      record(dir, { answers: [{ id: "r1-1", status: "disproved", evidence: "Ran it, the total is 0", by: "reviewer" }] });
      save(dir, "ledger");
    }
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
    assert.equal(check(body(line, "yes, owner")).code, 0, check(body(line, "yes, owner")).text);
    assert.match(check(body("all green", "yes")).text, /Verification/);
    assert.match(check(body(line, "")).text, /Round up\?/);
    assert.match(check(body(line, "yes").replace("## Why\n\nTotals were wrong.\n\n", "")).text, /Why/);
  });
});
