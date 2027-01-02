---
name: vet
description: Review a pull request in rounds that converge. Layer 0 gate first, then readers chosen by risk, a written bar, proof-backed findings, an answer for each, and a re-read of only the new diff, stopping for the owner after three. Use when examining a changeset, answering review comments, or drafting the PR body.
license: MIT
---

# Vet

Single job: take a diff from open to ready. The reviewer never edits the tree.

## Layer 0 first

Run `node .entropy/gate.mjs run`. It finds the branch this one merges into, or asks for `--base`.
If the project has no `.entropy/`, ask the owner whether to add it. With the plugin the program lies in
`../../scripts/`, seen from this skill's folder: run `node <that folder>/gate.mjs init` in the project.
A copied skill needs a clone of `github.com/vermaakarsh/entropy` for that.

| Exit | Meaning | Do |
| --- | --- | --- |
| 0 | PASS for this exact tree | Review. Its warnings are your first questions: what does each fix's test show, and why did tests go, or stop running? Where a wrong result costs much, ask for `gate.mjs mutate` too |
| 1 | FAIL | Fix first. Spend no review effort on it |
| 2 | could not decide | If the gate is red, error, or inconclusive, stop and repair the check |
| 3 | a copy of the base is red as well | Follow the message: `setup`, repair the base, or skip old failures with a reason |

Do not repeat what the gate decides. Oversized files are `WARN`, not a finding.

## Who reads, and how deeply

| The change | Readers | Depth |
| --- | --- | --- |
| Docs or a typo | The gate is enough. Where CI asks for a review, one quick read | low |
| Ordinary and small | One, from another model family than the author, or a person | high |
| Ordinary and large | Two, one of them from another model family than the author. Neither sees what the other found | high |
| Login, money, data loss, migration, a shared API | Two families, then one more who tries to disprove what they found | highest |
| Answers to findings | One, on the new diff only | medium |
| Rerunning a finding's command | The cheapest model that can run it | low |

Take the riskiest row that fits, but a check of answers is always the `Answers` row. All readers of a row
read the same open round. When the last is done, one of them records it once, with every name in `by` and
every family in `model`. Give each reader one change and a fresh context.

Short of budget, lower every depth one step, but never drop the second family. With only one family at
hand, use a fresh context, sign as `<model>, fresh context`, and say so in `checked`. Which model stands
for which row goes in your agent's own settings, not here: names go stale. Depth is its reasoning
setting. The rows are a starting point. Only the second reader has a first, small measurement behind it: on two past changes of
entropy, one found 1.3 of 5 known faults and two together 2.2.

## A round

1. **Bar.** Commit, then `gate.mjs review --start --bar "Blocks: ..."`. Two lines on what would block *this*
   change. Contrived cases and faults already on the base do not.
2. **Read** in a fresh context that has not seen the author's reasoning, read-only. Read the
   callers, not only the diff. Two axes, sequential:
   - **Spec & Behavior Fit.** Does it do what was asked? Failure, retry and repeat cases? Could each test fail?
   - **Standards & Structural Code Judo.** Is there a reframing that deletes branches? A quick fix hiding a root cause?
3. **Record** with `gate.mjs review --record <file>`, in the format of
   [references/proof-types.md](references/proof-types.md). Raise the class of fault with every
   place it occurs, not one line. Zero findings is a valid result.
   `BLOCKER` needs proof. A serious risk without it is `UNPROVEN-HIGH`, never buried in `NOTE`.
   Then `SHOULD-FIX`, and at most three `NOTE`s. Drop style nits.
4. **The author answers every finding:** `fixed` with a commit made since, `disproved` with
   evidence, or `accepted` by a named person. The author cannot dismiss a blocker alone.
5. **Again.** Run the gate, start the next round. The reviewer checks each answer and reads only the
   new diff. If a fix did not hold, raise the same finding again.

Commit `.entropy/review.jsonl` with the branch. Keep findings files and the pull request text
outside the repository, or pipe them in with `-`; a new file changes the tree under review.

## When to stop

- `gate.mjs review`, with no flags, exits 0: this tree is approved. Any later change makes that stale.
- **PREMISE:** a class came back in a later round. Stop patching cases. Reverse the default or
  replace the part.
- **round_limit:** after three rounds the approach is probably wrong. Ask the owner: one more
  round, accept as it is, or rethink. Pass on their exact words, never a guess.
- **PROMOTE:** a class was found in two changes. Leave a handoff note for `prune`. Do not load `prune` in this turn.

## Pull request text

Fill [references/pr-body.md](references/pr-body.md), then `gate.mjs review --body <file>` checks it.
For a design others must understand, follow one real example through each step, naming the file at each.

## Anti-jobs

- No silent code edits during review, and no merge decision. Branch rules own merging.
- No approval from silence, from a quota-limited bot, or for a different commit.
