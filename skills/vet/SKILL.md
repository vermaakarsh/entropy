---
name: vet
description: Review a changeset only after Layer 0. Sequential spec-fit, then structural Code Judo, with empirical proof for blockers. Use when examining a diff or drafting a short pull-request body.
license: MIT
---

# Vet

Single job: review a diff. Do not edit the tree during review.

## Layer 0 first

Run the consumer repo Layer 0 gate (`scripts/gate.mjs` or the repo's committed equivalent).
If the result is red, error, or inconclusive, stop. Do not spend review effort on a broken or unmeasured tree.
Quota-limited external reviewer bots are advisory. They never block a merge.

## Sequential two-axis review

Default is sequential. Parallel axes are opt-in.

1. **Spec & Behavior Fit.** Does the diff do what was asked? Are failure modes handled? Are tests behavioral?
2. **Standards & Structural Code Judo.** Is there a simpler reframing that deletes branches? Any quick-fix bandaid hiding a root cause?

## Proof filter

Severity:

- `BLOCKER` — needs a failing check, a reproducing command, or an exact invariant trace
- `UNPROVEN-HIGH` — a real race, auth gap, or invariant bug that lacks a quick failing test; still reported, never buried in `NOTE`
- `SHOULD-FIX` — meaningful simplification, missing behavioral test, or boundary leak
- `NOTE` — at most 3; never blocks

Unverified style nits are dropped.
Hand-written source that grows past 1,000 lines is `WARN`. Ignore lockfiles, snapshots, generated files, and fixtures.

## Output

Use [references/proof-types.md](references/proof-types.md) and [references/pr-body.md](references/pr-body.md).
Consumer branch rules own merging. This skill does not merge.

If the same review comment class appears `>= 2` times, emit a handoff note for `prune`. Do not load `prune` in this turn.

## Anti-jobs

- No silent code edits during review.
- No merge decision.
- No unverified style nits.
