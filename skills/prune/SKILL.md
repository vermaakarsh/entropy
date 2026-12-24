---
name: prune
description: Subtract dead code, slop, and leftover comments after an explicit user request. Encode a twice-seen mistake as a type, lint, or CI check backed by a failing-then-passing fixture.
license: MIT
disable-model-invocation: true
---

# Prune

Single job: subtract, then encode recurrences as structure. User-invoked only.

## First step (mandatory)

Verify the user explicitly requested deletion or encoding in this turn.
If the request is missing, stop. Do not delete anything.

## Subtract

- Delete dead code, unused exports, redundant comments, and slop.
- Audit unstructured prose docs. Drop claims that restate types or code.
- Convert an enforceable claim into a check; then delete the leftover prose.

## Encode a repeated mistake

A mistake class seen `>= 2` times may become a type, lint, or CI check only when:

1. A committed fixture fails before the check and passes after it.
2. A replay note on recent pull requests shows `< 5%` false positives.

Without that fixture, leave the finding as prose or cut it. Do not encode a nit.

## Guardrails

Never delete an operational or security guardrail before an enforcing check exists and fails on a real violation.

## Anti-jobs

- Never run unsolicited.
- Never encode a rule from prose alone.
- Never remove a guardrail first and hope a check appears later.
