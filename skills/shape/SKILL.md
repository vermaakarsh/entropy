---
name: shape
description: Shape module boundaries, domain models, and state machines so illegal states cannot be represented. Use when designing architecture or a throwaway prototype before production code.
license: MIT
---

# Shape

Single job: decide structure before production code exists.

## Do

1. Name the domain types and the states they may occupy.
2. Draw module boundaries as deep modules: a small interface hiding a large implementation (Ousterhout).
3. Make illegal states unrepresentable at type and constructor boundaries.
4. Write a throwaway prototype when the shape is still unknown. Discard it before production code.
5. Prefer a state machine over scattered booleans when transitions matter.

## Anti-jobs

- Do not implement the full feature.
- Do not open tickets, write tracker ceremony, or draft a project plan.
- Do not verify, falsify, or declare a change proven. That is a different job.
- Do not merge this work with verification or falsification in the same turn.

## Done

The caller has named types, legal states, module seams, and either a prototype result or a decision that the shape is already known.
