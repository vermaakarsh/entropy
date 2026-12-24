import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./helpers.mjs";

const ALLOWED = new Set(["shape", "prove", "vet", "prune", "none"]);

describe("trigger suite", () => {
  it("validates 80 generic prompts against the schema", () => {
    const text = readFileSync(join(REPO_ROOT, "evals/trigger-suite/prompts.jsonl"), "utf8");
    const rows = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(rows.length, 80);
    const counts = { shape: 0, prove: 0, vet: 0, prune: 0, none: 0 };
    const ids = new Set();
    for (const row of rows) {
      assert.equal(typeof row.id, "string");
      assert.equal(typeof row.prompt, "string");
      assert.ok(row.prompt.length > 0);
      assert.ok(ALLOWED.has(row.expect), row.expect);
      assert.equal(ids.has(row.id), false);
      ids.add(row.id);
      counts[row.expect]++;
    }
    for (const key of ALLOWED) assert.equal(counts[key], 16, key);
  });
});
