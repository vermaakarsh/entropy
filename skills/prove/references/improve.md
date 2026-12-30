# Is it better?

For anything tuned by trying: speed, bundle size, a prompt, an agent harness, a model.
`climb.mjs` keeps or reverts one change. It never promotes; a person decides that.

```json
{ "id": "cache-2", "hypothesis": "most misses repeat within a minute", "change": "cache for 60s",
  "direction": "lower", "min_effect": 5, "runs": 5, "base": "main",
  "metric": ["node", "eval/latency.mjs"], "harness": ["eval"],
  "guard": ["npm", "test"], "held_out": ["node", "eval/latency.mjs", "--held-out"] }
```

Commit the change on a branch, then run `node .entropy/climb.mjs try.json`. Each side is a clean copy
of its commit, and commands run from the top of the repository. The metric prints a number. For a
model or a harness, print one line of JSON with a score per case instead:

```json
{ "cases": { "a1": 1, "a2": 0 }, "groups": { "a1": "call-7", "a2": "call-9" }, "activations": 12, "answers_by": "person" }
```

`groups` names the source item each case came from, so copies count once. `activations` says how
often the changed part ran. The goal `simpler` needs it: the part must have run before, or the exam says
nothing about it, and without a count the answer is INCONCLUSIVE at best. A plain number becomes
`{ "value": 7, "activations": 12 }`. `answers_by` is `person` or `record`, never the system itself.

| Setting | Meaning |
| --- | --- |
| `min_effect` | Smallest gain worth having, in the metric's own unit: `5` for milliseconds, `0.02` for a 0 to 1 score |
| `harness` | Every file that decides the score, with its cases. Files the commands name are added for you |
| `setup` | Makes what git ignores in each copy: weights, a build, Python packages, which go into an environment of the copy's own. `node_modules` is cloned first. Needed when the change may alter dependencies |
| `goal` | `better` (default), or `simpler`: fewer lines in the files people look after, and no worse. Use it to remove scaffolding. Every file counts but tests, docs, lockfiles, data and generated code, and KEEP names what it counted |
| `min_cases`, `max_attempts` | Fewest independent cases (10), and tries before the exam is worn out (20) |

## Before the first try

1. Look at real failures, and name the one this change is meant to fix.
2. Commit the measuring files first. A change that edits them is INVALID.
3. Score doing nothing, a simple rule and the current version. Beat all of them.
4. Run the current version several times. If its own spread is larger than the gain you want,
   improve the exam, not the system.
5. Agree what must not get worse, which mistake is the dangerous one, and when to stop.

## What the verdict checks, in order

Same measuring files on both sides, the change really ran, the guard holds, held-out cases hold,
the gain beats `min_effect`, and the gain beats the noise between cases and between runs. The bar
rises with every try at one exam, on any branch: where scores repeat exactly, 3 runs do for the first
try, 4 for the second and 7 for the twentieth.

## How a loop fools itself

| Trap | Defense |
| --- | --- |
| Lucky run | Equal runs on both sides, compared as pairs. Never the best run. Whole-number scores need more runs |
| Stuck on a small hill | Five tries without a keep: change the layer, not the wording |
| Two edits that only work together | Make them one change with one hypothesis |
| Gaming the number | Pair it with a measure of harm, as the guard |
| Grading its own work | Read the result from the system of record, never from the agent's reply |
| Worn-out cases | Once held-out results guide a change, they are development data. Get fresh ones |

## Agent harnesses

- Log each action after it happens, with its real exit status and the record id it returned.
- Hold the model, tools, permissions, time limit and cases fixed. Re-baseline when the model
  changes, and try removing old scaffolding.
- Keep permissions, budgets and the exam outside what the loop may edit.
- The agent under test must not see that it is a test: not in its prompt, its folder names or its files. A model that
  judges must not know which version it reads.
- A repair that fires three times is an unfixed cause, not a working fix.
- Test the rare path on a copy with the fault injected. Three clean runs still allow a 63% failure rate.
- Slow the loop down once results stop moving.

## Models

- Never score against labels the system, or its teacher, wrote. With no outside answers, report n/a.
- Split first, then augment only training data. Check overlap on the final text, then again with
  names, numbers, case and punctuation removed.
- Count source items, not copies, for every class. Mark a class too rare to judge; do not
  invent data to hide it, and do not let a good average cover it.
- Identify data, weights, rules and scorer by content hash. Promote only the exact bytes scored.
- Labels and trade-offs belong to the owner. List unclear cases, suggest an answer, leave it blank.
