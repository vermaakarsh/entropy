# Recording a round

```json
{
  "verdict": "CHANGES",
  "findings": [{
    "class": "empty-input", "severity": "BLOCKER", "path": "src/cart.ts", "line": 40,
    "claim": "An empty cart gives the wrong total, also in refund.ts:12",
    "proof": { "command": "node cart.mjs []", "exit_code": 1, "observed": "NaN" }
  }],
  "answers": [{ "id": "r1-1", "status": "fixed", "evidence": "3f2c1ab" }]
}
```

- `verdict`: `APPROVE` or `CHANGES`. `APPROVE` is refused while a blocker is open.
- `class`: a short slug for the kind of mistake. Reuse the same slug; repeats are counted by it.
- `origin`: `introduced` (default) or `pre-existing`. A fault already on the base never blocks.
- `answers`: `fixed` needs a commit, `disproved` needs evidence, `accepted` needs `by`.

A `BLOCKER` needs one of:

1. A command with its exit code and what it showed: a failed check or a reproduction.
2. A `trace`: the exact code path, with files and lines, that breaks a named invariant.

`UNPROVEN-HIGH` is for a race, an auth gap or a broken invariant with no quick failing test. Say what proof is missing.
For a security claim, name the boundary crossed and what an attacker gains. No boundary, no finding.
Drop taste, future hypotheticals and style.
