# Scope

`entropy` owns four software-engineering jobs: `shape`, `prove`, `vet`, and `prune`.
Measurement loops live in `scripts/climb.mjs`, not in a skill. Layer 0 lives in
`scripts/gate.mjs`, not in prose.

## The bar

An idea stays open only if it clears **both** parts:

1. **Observed failure.** It describes something that went wrong in a real session:
   what ran, what happened, what was expected. A hypothetical improvement does not
   clear this part.
2. **Fits the philosophy.** It is not listed in [`.out-of-scope/`](./.out-of-scope/),
   not a config option, not a harness-specific branch, and not a one-off tweak for
   a single workflow. Those belong in the consumer repo.

## Ownership

| Skill | Owns | Does not own |
| --- | --- | --- |
| `shape` | Module boundaries, domain models, type-level illegal-state bans, throwaway prototypes | Full feature implementation, ticket bureaucracy, verification |
| `prove` | Falsifiable verdicts, vertical-slice TDD, tight-loop diagnosis | Declaring work done from inspection |
| `vet` | Layer 0-first pull-request review, proof-filtered findings, PR body | Silent edits, merge decisions |
| `prune` | User-requested subtraction and fixture-backed rule encoding | Unsolicited deletion, guardrail removal |

## Anti-sprawl

- No fifth skill without a new observed failure that none of the four can own.
- No router skill. Harness invocation plus `CANON.md` is the entry point.
- No hyphenated two-word skill names.
- `climb` is a maintainer script. It is not a skill.
- Skill descriptions stay disjoint (token Jaccard `< 0.3`).
- One model-invoked skill per turn. `vet` may emit a handoff note for `prune`; it
  never loads `prune` in the same turn.

## Trigger quarantine

If another pack already auto-triggers on design, test, review, or cleanup:

1. Run `node scripts/doctor.mjs --dirs <skill-roots...>`.
2. Disable the overlapping model-invoked skills (and any parent orchestrator that
   loads them) in that harness.
3. If the team will not disable the other pack, invoke `entropy` skills by name
   only. Never leave two model-invoked skills enabled for the same trigger.

Negative instructions inside `entropy` cannot restrain a different pack.
