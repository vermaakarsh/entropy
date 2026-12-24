import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scanOverlap } from "../scripts/doctor.mjs";
import { REPO_ROOT, runNode, tmpDir } from "./helpers.mjs";

describe("doctor", () => {
  it("scans entropy skills without mutating anything", () => {
    const report = scanOverlap([join(REPO_ROOT, "skills")]);
    assert.equal(report.skills.length, 4);
    assert.equal(report.findings.filter((f) => f.kind === "name-collision").length, 0);
  });

  it("detects a colliding foreign skill and stays read-only", () => {
    const dir = tmpDir("doc-");
    mkdirSync(join(dir, "review-pr"), { recursive: true });
    writeFileSync(
      join(dir, "review-pr", "SKILL.md"),
      "---\nname: review-pr\ndescription: Review a pull request diff and report findings.\n---\n\n# Review\n",
    );
    const report = scanOverlap([join(REPO_ROOT, "skills"), dir]);
    assert.ok(report.findings.some((f) => f.kind === "trigger-quarantine"));
    const run = runNode([join(REPO_ROOT, "scripts/doctor.mjs"), "--dirs", dir, "--json"]);
    assert.equal(run.code, 0, run.stderr);
    const json = JSON.parse(run.stdout);
    assert.ok(Array.isArray(json.guidance));
  });

  it("requires --dirs", () => {
    const run = runNode([join(REPO_ROOT, "scripts/doctor.mjs")]);
    assert.equal(run.code, 2);
  });
});
