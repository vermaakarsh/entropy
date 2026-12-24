# Trigger suite

`prompts.jsonl` holds 80 generic software-engineering prompts: 16 each for
`shape`, `prove`, `vet`, `prune`, and `none` (no skill needed).

Each line is one JSON object: `{ "id", "prompt", "expect" }`.

This suite is a T1 template. Running it against a live harness is a pilot
step, not a merge gate. T0 only validates the schema and the count.
