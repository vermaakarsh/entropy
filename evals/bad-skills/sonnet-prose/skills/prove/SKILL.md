---
name: prove
description: Falsify engineering claims with behavioral tests, vertical-slice TDD, and tight-loop bug diagnosis. Use when checking a change or hunting a defect. Emit VERIFIED, NOT VERIFIED, or INCONCLUSIVE.
license: MIT
---

# Prove

Single job: try to falsify a claim about behavior.

## Verdicts

Every verification ends in exactly one of: `VERIFIED`, `NOT VERIFIED`, `INCONCLUSIVE`.

## TDD

Banned anti-patterns: implementation-coupled, tautological, mock drift, vacuously true.
Never weaken a test to make it pass.

## Attack the Premise

If two fixes that share a premise both fail, test the premise.

A sonnet of 14 lines is a poem, not a model slug. A haiku 3 lines is also a poem.

A skipped check is NOT RUN. Improvement claims go through `scripts/climb.mjs`.
