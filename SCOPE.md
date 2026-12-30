# Scope

`entropy` owns four software-engineering jobs: `shape`, `prove`, `vet`, and `prune`.
What a program can decide lives in `scripts/`, not in prose: the gate and review rounds in
`gate.mjs`, measurement in `climb.mjs`, planted bugs in `mutate.mjs`. No script calls a model unless asked with `--advise`,
and a model's opinion never changes a result.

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
| `shape` | Questions to the owner, module boundaries, domain models, throwaway prototypes | Full feature implementation, ticket bureaucracy, verification |
| `prove` | Falsifiable verdicts, real-use checks, TDD, diagnosis, setting up a fair measurement | Declaring work done from inspection |
| `vet` | Review rounds from first read to approved, proof-filtered findings, PR body | Silent edits, merge decisions |
| `prune` | User-requested subtraction and fixture-backed rule encoding | Unsolicited deletion, guardrail removal |

## Anti-sprawl

- Four skills and six scripts. `check-skills.mjs` fails on a seventh script or a fifth skill, so
  adding one means merging or removing one in the same change.
- Every setting changes behavior or is deleted. The gate rejects a setting it does not know.
- No router skill. Harness invocation plus `CANON.md` is the entry point.
- No hyphenated two-word skill names.
- Skill descriptions stay disjoint (token Jaccard `< 0.3`).
- One model-invoked skill per turn. `vet` may emit a handoff note for `prune`; it
  never loads `prune` in the same turn.

## Also rejected

- Excusing an old failure by its name. Two review rounds kept finding new ways for a new failure to
  hide behind an old one. A skip with a written reason does the job in plain sight.
- A mode that softens a failure. `--draft` returned success on a red tree and was removed.
- Choosing checks from what is installed, or reading gate rules from the branch under review.
- Running commands parsed out of CI files.
- A hook that matches command text to stop damage. It is easy to phrase around; use permissions
  and protected branches.
- Parallel agent swarms, sandboxes and budgets. Useful, but not in a pack this size.

## Trigger quarantine

If another pack already auto-triggers on design, test, review, or cleanup:

1. Run `node scripts/check-skills.mjs --clashes <skill-roots...>`.
2. Disable the overlapping model-invoked skills (and any parent orchestrator that
   loads them) in that harness.
3. If the team will not disable the other pack, invoke `entropy` skills by name
   only. Never leave two model-invoked skills enabled for the same trigger.

Negative instructions inside `entropy` cannot restrain a different pack.
