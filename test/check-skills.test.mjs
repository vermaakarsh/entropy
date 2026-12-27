import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkHeldBy,
  checkSkillTree,
  classifyPath,
  jaccard,
  parseFrontmatter,
  parseStrictYaml,
  runNegativeSuite,
  scanDenylist,
  loadDenylist,
} from "../scripts/check-skills.mjs";
import { REPO_ROOT, runNode } from "./helpers.mjs";

describe("frontmatter parser", () => {
  it("parses standard keys", () => {
    const { data, body } = parseFrontmatter("---\nname: prove\ndescription: x\nlicense: MIT\n---\n\n# Body\n");
    assert.equal(data.name, "prove");
    assert.match(body, /Body/);
  });

  it("rejects duplicate keys", () => {
    assert.throws(() => parseStrictYaml("name: a\nname: b\n"), /duplicate key/);
  });
});

describe("entropy skill tree", () => {
  it("passes check-skills on this repo", () => {
    const report = checkSkillTree(REPO_ROOT);
    assert.equal(report.ok, true, report.failures.join("\n"));
  });

  it("keeps description Jaccard below 0.3", () => {
    const report = checkSkillTree(REPO_ROOT);
    assert.equal(report.ok, true, report.failures.join("\n"));
    assert.ok(jaccard("alpha beta gamma", "alpha beta gamma") === 1);
  });
});

describe("canon", () => {
  const scripts = ["gate.mjs", "review.mjs", "climb.mjs"];
  const problems = (line) => checkHeldBy(line, REPO_ROOT, scripts);
  it("makes every rule name something that exists, or admit it is judgement", () => {
    assert.deepEqual(problems("1. A rule. Held by: `gate.mjs`, `round_limit`"), []);
    assert.deepEqual(problems("1. A rule. Held by: judgement"), []);
    assert.match(problems("1. A rule nobody holds.").join(), /does not say/);
    assert.match(problems("1. A rule. Held by: hope").join(), /does not say/);
    assert.match(problems("1. A rule. Held by: `no-such-check`").join(), /no script has/);
  });
});

describe("classifier", () => {
  it("classifies D M B G and fails closed", () => {
    assert.equal(classifyPath("README.md"), "D");
    assert.equal(classifyPath("LICENSE"), "M");
    for (const path of ["AGENTS.md", "CLAUDE.md", ".out-of-scope/climb-as-skill.md", ".claude-plugin/plugin.json", "docs/new.md"]) {
      assert.equal(classifyPath(path), "G", `${path} steers agents or records a decision`);
    }
    assert.equal(classifyPath("skills/vet/SKILL.md"), "B");
    assert.equal(classifyPath("skills/vet/references/pr-body.md"), "B");
    assert.equal(classifyPath("scripts/gate.mjs"), "G");
    assert.equal(classifyPath(".github/workflows/check.yml"), "G");
    assert.equal(classifyPath(".entropy/gate.json"), "G");
    assert.equal(classifyPath("evals/README.md"), "G");
    assert.equal(classifyPath("SCOPE.md"), "G");
    assert.equal(classifyPath("CODEOWNERS"), "G");
    assert.equal(classifyPath("mystery.bin"), "G");
  });

  it("prints classifier rows", () => {
    const run = runNode([
      join(REPO_ROOT, "scripts/check-skills.mjs"),
      "--classify",
      "README.md",
      "skills/shape/SKILL.md",
      "scripts/gate.mjs",
    ]);
    assert.equal(run.code, 0);
    assert.match(run.stdout, /^D\tREADME.md$/m);
    assert.match(run.stdout, /^B\tskills\/shape\/SKILL.md$/m);
    assert.match(run.stdout, /^G\tscripts\/gate.mjs$/m);
  });
});

describe("denylist precision", () => {
  it("does not flag sonnet or haiku prose", () => {
    const denylist = loadDenylist(REPO_ROOT);
    const hits = scanDenylist("A sonnet of 14 lines and a haiku 3 lines.", denylist);
    assert.equal(hits.length, 0);
    assert.equal(scanDenylist(".claude-plugin/plugin.json", denylist).length, 0);
  });

  it("flags the negative-control model slug fixture", () => {
    const denylist = loadDenylist(REPO_ROOT);
    const text = readFileSync(
      join(REPO_ROOT, "evals/bad-skills/model-slug/skills/prove/SKILL.md"),
      "utf8",
    );
    const hits = scanDenylist(text, denylist);
    assert.ok(hits.some((h) => h.kind === "model_slug"));
  });
});

describe("negative controls", () => {
  it("fails every bad skill and passes the sonnet fixture", () => {
    const report = runNegativeSuite(join(REPO_ROOT, "evals/bad-skills"), loadDenylist(REPO_ROOT));
    assert.equal(report.ok, true, JSON.stringify(report.results, null, 2));
    const sonnet = report.results.find((r) => r.name === "sonnet-prose");
    assert.equal(sonnet.expect, "pass");
    assert.equal(sonnet.passed, true, sonnet.failures.join("\n"));
    for (const row of report.results.filter((r) => r.name !== "sonnet-prose")) {
      assert.equal(row.ok, true, `${row.name} did not fail for its planted reason: ${row.failures.join("; ")}`);
    }
  });
});
