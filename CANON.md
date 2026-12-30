# Canon

Each rule names what holds it. "Judgement" is an honest answer, and a gap you can count.

1. Trust structure and types first, checks second, prose last. Held by: judgement
2. A program decides. A model may advise, only when asked, and never changes the result. Held by: `advise`
3. A check that is red, or could not look, is never a pass. Held by: `base_red`, `base_unreadable`, `no_units`
4. A change never edits its own judge. Held by: `gate-changed`, `climb.mjs`
5. A result covers one exact version. Any later edit makes it stale. Held by: `tree_changed`, `gate_stale`, `stale_review`
6. A check or a test counts only after it has failed for the right reason. Held by: `unproven_rule`; for a fix only a warning, `fix-proof-unclear`; for the rest a question, `mutate`
7. Fewer tests running is not green. Held by: `tests-dropped`, `test-off`, and two warnings, `tests-skipped` and `tests-not-counted`
8. Ask the owner only what they alone can decide, with a recommended answer. Held by: `pr_body`
9. Repair the first place it went wrong. If a class returns, attack the premise. Held by: `review.mjs`
10. Review converges or stops for a person. Held by: `open_findings`, `round_limit`
11. The codebase is memory. A mistake seen twice becomes a check, and its prose is deleted. Held by: `review.mjs`
12. Better means measured on both versions, beyond the noise. Held by: `climb.mjs`
