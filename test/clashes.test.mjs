import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scanOverlap } from "../scripts/check-skills.mjs";
import { REPO_ROOT, runNode, tmpDir } from "./helpers.mjs";

describe("clashes with other skill packs", () => {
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
    const run = runNode([join(REPO_ROOT, "scripts/check-skills.mjs"), "--clashes", dir, "--json"]);
    assert.equal(run.code, 0, run.stderr);
    const json = JSON.parse(run.stdout);
    assert.ok(Array.isArray(json.guidance));
  });

  it("reads ordinary multi-line YAML, and never calls unread input clean", () => {
    const dir = tmpDir("doc-");
    mkdirSync(join(dir, "folded"), { recursive: true });
    writeFileSync(join(dir, "folded", "SKILL.md"), "---\nname: folded\ndescription: >-\n  Review a pull request\n  before merge.\ntags: [a]\n---\n\n# X\n");
    assert.ok(scanOverlap([dir]).findings.some((f) => f.owned === "vet"));
    const clashes = (path) => runNode([join(REPO_ROOT, "scripts/check-skills.mjs"), "--clashes", path]);
    assert.equal(clashes(dir).code, 0);
    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "SKILL.md"), "no header\n");
    assert.equal(clashes(dir).code, 2);
    assert.equal(clashes(join(dir, "no-such-folder")).code, 2);
  });

  it("requires a folder", () => {
    const run = runNode([join(REPO_ROOT, "scripts/check-skills.mjs"), "--clashes"]);
    assert.equal(run.code, 2);
  });
});
