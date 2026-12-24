# entropy

Portable software-engineering skills and a deterministic Layer 0 gate.
Language-agnostic. Zero runtime dependencies. Node `>= 20`.

**Status: v0.9 pilot.** Packaging checks, contract greps, negative controls, and
Layer 0 fixtures are in tree. Behavioral quality is not claimed. Small-`n` evals
catch gross breakage only; see [evals/README.md](evals/README.md) for the verified
binomial and power numbers.

## What this is

Four single-word skills:

| Skill | Invocation | Job |
| --- | --- | --- |
| [`shape`](skills/shape/SKILL.md) | model | Deep modules, domain models, illegal states unrepresentable, throwaway prototypes |
| [`prove`](skills/prove/SKILL.md) | model | Falsifiable verification, vertical-slice TDD, tight-loop diagnosis |
| [`vet`](skills/vet/SKILL.md) | model | Layer 0-first pull-request review with a proof filter |
| [`prune`](skills/prune/SKILL.md) | user only | Subtract slop; encode a twice-seen mistake into a check |

Plus standalone scripts: `scripts/gate.mjs` (Layer 0), `scripts/check-skills.mjs`,
`scripts/doctor.mjs`, `scripts/climb.mjs`.

This repo is a standalone craft pack. It is not a router over other skill
collections, and it is not a drop-in additive layer. If another pack already
auto-triggers on the same moments, quarantine those triggers (`SCOPE.md`) or
invoke these skills by name.

## Drop-in (`< 5 min`)

```bash
# 1. Copy or plugin-install the four skill folders into the harness skill root.
# 2. Discover this consumer repo's own checks once, then commit the manifest:
node scripts/gate.mjs init
git add .entropy/gate.json

# 3. Run Layer 0. Exit 0 is PASS. Exit 2 is ERROR/INCONCLUSIVE, never a silent pass.
node scripts/gate.mjs run --json

# 4. If other skill packs are installed, scan for trigger overlap (read-only):
node scripts/doctor.mjs --dirs ./skills /path/to/other/skills
```

`vet` stops when Layer 0 is red, error, or inconclusive. Review tokens are not
spent on a broken tree.

## Layer 0 exit codes

| Code | Meaning |
| --- | --- |
| `0` | `PASS` — every required check examined at least `min_count` units and produced no new findings |
| `1` | `FAIL` or `TIMEOUT_FAIL` — a check failed, or a previously passing check timed out |
| `2` | `ERROR` / `INCONCLUSIVE` — missing tool, zero units, bad config, or timeout on an unbaselined check |
| `3` | `BASE_RED` — the base ref itself fails and no fingerprint baseline was provided |

A process that exits `0` after running zero tests is `ERROR`, not `PASS`.

## Verify this repo

```bash
node --test test/
node scripts/check-skills.mjs
node scripts/gate.mjs run
```

CI emits a single required `gate-summary` check. Auto-merge, when enabled, accepts
only unlinked docs and inert metadata. Skill text, scripts, gate config, CI, and
evals never auto-merge.

## License

MIT. See [LICENSE](LICENSE).
