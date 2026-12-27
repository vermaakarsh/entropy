# Recording a round

```json
{
  "verdict": "CHANGES",
  "by": "second reader", "model": "another family", "depth": "high",
  "checked": "Read cart.ts and its two callers, ran the empty and the 10,000-item cart",
  "findings": [{
    "class": "empty-input", "severity": "BLOCKER", "path": "src/cart.ts", "line": 40,
    "claim": "An empty cart gives the wrong total, also in refund.ts:12",
    "proof": { "command": "node cart.mjs []", "exit_code": 1, "observed": "NaN" }
  }],
  "answers": [{ "id": "a3f9-1", "status": "fixed", "evidence": "3f2c1ab" }]
}
```

- `verdict`: `APPROVE` or `CHANGES`. `APPROVE` is refused while a blocker is open.
- `by` and `checked`: who reviewed, not the author, and what they read and ran. Names are taken on trust.
  Anyone who wrote a commit, or solved a conflict in a merge, also by keeping one side, is an author.
  Merging the target in is not writing. Several readers share one record: `"by": "Ann, second reader"`.
- `model` and `depth`, when a model read it: its family, and `low`, `medium`, `high` or `highest`.
- `class`: a short slug for the kind of mistake. Reuse the same slug; repeats are counted by it.
- `origin`: `introduced` (default) or `pre-existing`. A fault already on the base never
  blocks, but it stays in the output.
- `answers`: usually a file of their own. `fixed` needs a commit made after the finding, `disproved`
  needs evidence, `accepted` needs `by`.
- `encoded`: `[{ "class": "empty-input", "held_by": "src/cart.ts" }]`, once a type, test or check prevents the class.

A `BLOCKER` needs one of:

1. A command with its exit code and what it showed: a failed check or a reproduction.
2. A `trace`: the exact code path, with files and lines, that breaks a named invariant.

`UNPROVEN-HIGH` is for a race, an auth gap or a broken invariant with no quick failing test. Say what proof is missing.
For a security claim, name the boundary crossed and what an attacker gains. No boundary, no finding.
Drop taste, future hypotheticals and style.
