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
If its scope is unclear, list what you would remove and ask once.

## Subtract

- Delete dead code, unused exports, settings nothing reads, redundant comments, and slop.
- Sort each claim in the docs: restates code, delete it; enforceable, make it a check and then
  delete it; real judgement, keep it short.
- Anything added must name what was removed to pay for it.

## Encode a repeated mistake

`gate.mjs review` prints `PROMOTE <class>` when a class was found in two changes. Fix it at the
highest level that works: make it impossible with a type or an interface, then block it with a
check, then catch it with a test. Prose is last.

A line rule goes in `.entropy/gate.json`, with the class as its `id`:

```json
{ "id": "raw-sql", "files": "\\.ts$", "pattern": "query\\(`",
  "fix": "Use the builder in db.ts", "bad": "query(`select 1`)", "good": "query(select(1))" }
```

The gate refuses a rule that misses `bad` or flags `good`, and runs a new rule on the branch that
adds it. For a type or a test instead, record it as `encoded` so that `PROMOTE` stops. Before keeping it:

1. Put the original mistake back and watch the check fail, by the route a user would meet it.
2. Replay it on recent merged changes: `< 5%` false alarms, or cut it.
3. Confirm CI or a hook runs it. A check nobody runs is prose.
4. Delete the paragraph it replaces.

## Guardrails

Never delete an operational or security guardrail before an enforcing check exists and fails on a real violation.

## Anti-jobs

- Never run unsolicited.
- Never encode a style nit, or a rule from prose alone.
- Never remove a guardrail first and hope a check appears later.
