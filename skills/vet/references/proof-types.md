# Proof types

A `BLOCKER` needs one of:

1. A deterministic check that failed (Layer 0, test, type error, lint).
2. A reproducing command with its exit code and observed output.
3. An exact code-path trace that shows the broken invariant.

`UNPROVEN-HIGH` is for a serious defect that cannot yet be reduced to a quick failing test: a race, an auth gap, a broken invariant. Record the missing proof and the risk. Do not downgrade it to `NOTE`.

Drop claims that are only taste, future hypotheticals, or style preference.
