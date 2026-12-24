import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decide, median, parseRuns } from "../scripts/climb.mjs";
import { runNode, tmpDir } from "./helpers.mjs";
import { REPO_ROOT } from "./helpers.mjs";

describe("climb math", () => {
  it("computes median of odd and even runs", () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.deepEqual(parseRuns("1, 2,3"), [1, 2, 3]);
  });

  it("KEEP / REVERT / INCONCLUSIVE / INVALID", () => {
    const base = {
      harnessHash: "abc",
      envId: "local",
      minEffect: "1",
      guardrail: "pass",
      variables: 1,
      direction: "lower",
      beforeRuns: "10,10,10",
      afterRuns: "8,8,8",
    };
    assert.equal(decide(base).verdict, "KEEP");
    assert.equal(decide({ ...base, afterRuns: "12,12,12" }).verdict, "REVERT");
    assert.equal(decide({ ...base, afterRuns: "9.5,9.5,9.5" }).verdict, "INCONCLUSIVE");
    assert.equal(decide({ ...base, harnessHash: "" }).verdict, "INVALID");
    assert.equal(decide({ ...base, variables: 2 }).verdict, "INVALID");
    assert.equal(decide({ ...base, guardrail: "fail" }).verdict, "REVERT");
    assert.equal(decide({ ...base, expectedHarnessHash: "zzz" }).verdict, "INVALID");
  });
});

describe("climb cli", () => {
  it("dry-run writes JSON and does not touch the log", () => {
    const dir = tmpDir("climb-");
    const log = join(dir, "decision.tsv");
    const run = runNode([
      join(REPO_ROOT, "scripts/climb.mjs"),
      "--dry-run",
      "--json",
      "--id",
      "c1",
      "--hypothesis",
      "cache parser",
      "--change",
      "memoize",
      "--before-runs",
      "10,11,10",
      "--after-runs",
      "8,8,9",
      "--direction",
      "lower",
      "--min-effect",
      "1",
      "--harness-hash",
      "abc",
      "--env-id",
      "local",
      "--guardrail",
      "pass",
      "--held-out",
      "held-out unchanged",
      "--log",
      log,
    ]);
    assert.equal(run.code, 0, run.stderr);
    const json = JSON.parse(run.stdout);
    assert.equal(json.verdict, "KEEP");
    assert.equal(json.dryRun, true);
    assert.throws(() => readFileSync(log, "utf8"));
  });
});
