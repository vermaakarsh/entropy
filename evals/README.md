# Evals

Three tiers. Cheap tiers gate merges. Expensive tiers never pretend to prove quality.

## T0 — static (`< 60s`, 0 model tokens)

`node scripts/check-skills.mjs`: contract phrases, denylist, links, Jaccard `< 0.3`,
canon holders and surface limits. Each folder in `bad-skills/` must fail for the reason in
its `EXPECT_FAIL`. Together with `npm test` and the gate, this is the merge gate.

## T1 — non-regression smoke

The 80-prompt trigger suite in `trigger-suite/` plus multi-language Layer 0
fixtures. A no-skill control arm is admitted only when its baseline pass rate
sits between 20% and 70%. Hidden tests, if used, stay outside the agent
workspace. T1 catches breakage. It does not prove a prose edit improved code.

## T2 — power-sized paired arms

Used only when claiming an improvement. One-sided `alpha = 0.05`, 80% power,
detecting `0.70 -> 0.75 / 0.80 / 0.90` needs about `986 / 231 / 49` trials per
arm. Two-sided detection of `0.90 -> 0.70` or `0.80 -> 0.70` needs about
`62 / 294` per arm.

## Why small-`n` evals only catch gross breakage

- Trigger `28/30` has a one-sided 95% lower bound of about `0.80`.
- A true 80% skill still passes a 20/24 T1 suite about 45.6% of the time.
- `cand >= base` on `n = 5` keeps a no-op (`0.70` vs `0.70`) about 63.6% of the
  time and a real drop (`0.80` vs `0.70`) about 49.9% of the time.
- Ten independent 5% false-keep chances compound to `1 - 0.95^10 = 40.1%`.
- Zero failures in `n = 3 / 5 / 10 / 20 / 30` still leave a one-sided 95% upper
  bound of `63.2% / 45.1% / 25.9% / 13.9% / 9.5%`.

## What was measured for `shape` and `vet`, January 2027

Blind runs of one small model, on cases kept outside this repository so that no model learns them. A second model judged
without knowing which text was which. Two or three runs each, so only the large differences mean something.

| Question | Before | After or beside it |
| --- | --- | --- |
| Points only the owner can settle that `shape` raises, 5 requests used for tuning | 32 of 40 | 39 of 40 |
| The same, 5 requests kept aside | 35 of 46 | 39 of 46, before the line on small tasks was added |
| Small tasks where it waits for an answer | 4 of 4 | 0 of 8 |
| Faults found with `vet` in two large changes kept aside, one run | 7 of 14 without the skill | 10 of 14 |
| Known faults found in two past changes of entropy, of 5 each. Lists of single readers, with and without a skill, put together in pairs | 1.3 by one reader | 2.2 by two |

Tried and not kept: a page of things to look for in each language (23 of 28 faults, 27 without it), a step that says
to run and attack the change (no gain), and a pointer to the rules on models (17 of 21, and 14 of 14 without it). Small changes of 40
lines were no exam at all: every reader found all faults, also without a skill.

v0.10 ships T0 and the T1 templates. T2 is out of the merge path until a pilot
declares a claim that needs it.
