---
name: prove
description: Falsify engineering claims with behavioral tests, vertical-slice TDD, and tight-loop bug diagnosis. Use when checking a change or hunting a defect. Emit VERIFIED, NOT VERIFIED, or INCONCLUSIVE.
license: MIT
---

# Prove

Single job: try to falsify a claim about behavior.

## Verdicts

Every verification ends in exactly one of: `VERIFIED`, `NOT VERIFIED`, `INCONCLUSIVE`.
`VERIFIED` requires a command that ran and an observed result. Inspection is not a verdict.
A successful compile is not a verdict.

## TDD

Work in vertical slices: one failing behavioral test, then the smallest change that passes it.
Banned anti-patterns:

- **implementation-coupled** — asserts internals, private methods, or mock call order
- **tautological** — recomputes the expected value the way the code does
- **mock drift** — the double returns behavior the real dependency never would
- **vacuously true** — passes on an empty fixture or because nothing ran

Never weaken a test to make it pass.

## Diagnosis

On a bug, follow [references/diagnose.md](references/diagnose.md): build a tight red/green loop, redact secrets from logs, then change one variable.

## Attack the Premise

If two fixes that share a premise both fail the same gate, stop patching and test the premise directly.

## Anti-jobs

- Never declare a change done from reading the diff.
- Never treat a green compile as proof.
- Never skip the failing test because the edit looks obvious.
