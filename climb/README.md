# Climb

`climb` is a maintainer loop, not a skill. Drive it with `scripts/climb.mjs`.

## Rules

1. Freeze the harness. Record `harness_hash` and `env_id`.
2. Declare one metric, one direction, and `min_effect` before measuring.
3. Change exactly one variable.
4. Measure the median of `N` runs. Check the guardrail. Note the held-out split.
5. Verdict is one of `KEEP`, `REVERT`, `INCONCLUSIVE`, `INVALID`.
6. Append a TSV row. A later revert must not erase history (`.gitattributes` uses `merge=union`).

`KEEP` requires the metric to move past `min_effect` in the right direction, the guardrail to stay green, and the held-out split not to regress.

`INCONCLUSIVE` is the honest result when `|delta| < min_effect`.

`INVALID` is the result when the harness hash changed, `min_effect` was missing, more than one variable moved, or the guardrail was not run.

Do not climb daily. Prefer a weekly cadence or a failure-triggered experiment.

```bash
node scripts/climb.mjs --dry-run --json \
  --id c1 \
  --hypothesis "cache the parser" \
  --pyramid-level lint \
  --change "memoize parse" \
  --before-runs 10,11,10 \
  --after-runs 8,8,9 \
  --direction lower \
  --min-effect 1 \
  --harness-hash abc \
  --env-id local \
  --guardrail pass \
  --held-out "held-out fixtures unchanged"
```
