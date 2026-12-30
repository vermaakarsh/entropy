# entropy in detail

[What the gate holds](#what-the-gate-holds) · [The programs](#the-programs) · [Reviews in CI](#reviews-in-ci) ·
[Your own rules](#your-own-rules) · [Using a model](#using-a-model) · [How the skills work together](#how-the-skills-work-together) ·
[Not covered](#not-covered) · [How this repository is checked](#how-this-repository-is-checked)

## What the gate holds

`gate.mjs run` has no setting that turns any of this off. The list also says what gets past it.

- It finds the base and uses the **base's** rules. Rules the branch adds run too.
- It scans committed, uncommitted and untracked lines, and secrets in any commit on the branch, also in
  files that `.gitattributes` hides from diffs. It cannot search binary files or those over 50 MB, and
  says how many there are. A value under a name such as `token` is reported unless it is clearly words,
  a reference or a version; add a harmless one to `known_safe`. In a lockfile such a name may be a
  package, so only known key formats count there. What looks like a label is missed: a secret made only
  of plain words, one in another script such as Chinese or Cyrillic, a token of words with a number set
  apart (`blue-orange-77`), and 1 in 10 random values of 8 small letters.
- Fewer tests running than on the base fails, skipped ones included, unless a commit says
  `Tests-Removed: <reason>`. Then it warns, with the numbers of each suite. It also warns when more
  tests are skipped than on the base, in whatever way the skip is written. If it cannot count the tests,
  as with the parsers `exit-code` and `file-count`, it says so. Give each run of a test tool a check of
  its own: of `pytest a && pytest b` only the first is counted, and of two different tools only one.
  Node counts a test file with no test in it as one test. Run `unittest` with `-v` on Python 3.11 or
  later: otherwise a new class that skips itself in `setUpClass` looks like a dropped test.
- A red check never passes, not even when the base is red too: no program can be sure which failure
  is the old one. Skip each old failure with a `reason: <why>` on its line, and add that commit line.
  The suite is then green, and a new failure shows.
- It runs the tests of a commit named `fix:` on the code before it. If none fails there, or a fix has
  no test, it warns. It cannot tell a test that misses the fault from one that only a type check
  would fail, so the reviewer asks.
- A silenced lint or type, or a mark that turns a test off such as `it.skip`, needs a comment with
  `reason: <why>` on its line. A secret is never excused that way.
- The base runs in a private copy with its own `node_modules`, submodules and build folder, and no
  setting that names your checkout. What `setup` installs with Python goes into an environment of the
  copy's own, or the `.venv` it makes there. If yours leads out of the copy anyway, as an editable
  Python install or a package linked from another folder does, it says so and asks for `setup`. A
  command that writes to a fixed place, such as a database or a global install (`npm -g`,
  `go install`), still does.
- The copy lacks what git ignores, such as generated files. If that makes it red, the output shows
  its error, and `setup` can make what is missing. If the branch removes or replaces a submodule,
  the gate compares the rest, and warns.
- If it could not look, the answer is an error, not a pass.

## The programs

| Command | Answers | Exit codes |
| --- | --- | --- |
| `gate.mjs run` | Can this exact tree go to review? | 0 PASS, 1 FAIL, 2 could not decide, 3 a copy of the base is red as well |
| `gate.mjs review` | Is this exact tree approved, and what is open? | the same |
| `climb.mjs <spec.json>` | Is this version better? | 0 KEEP, 1 REVERT, 2 INVALID, 3 INCONCLUSIVE |

Each `<file>.mjs` runs with `node`: from `.entropy/` in your project, or from `scripts/` in a clone of this
repository.

## Reviews in CI

`vet` keeps the rounds of a review in `.entropy/review.jsonl`. Once you use it, add this line below the gate's
line in your workflow, so that a pull request also needs its approval:

```yaml
          node "$RUNNER_TEMP/judge/.entropy/gate.mjs" review --base "origin/$TARGET"
```

## Your own rules

Your own rules go in `gate.json` under `rules`, each with a `bad` and a `good` example. The gate
refuses a rule that fails its own proof. See [`prune`](../skills/prune/SKILL.md).

## Using a model

Nothing here calls one. To hear a second opinion, set `"advisor": ["your-command"]` in `gate.json`
and run `gate.mjs run --advise`. It gets the report as JSON on stdin and its words are printed under
the result. It cannot change the result. Findings written by a model go through
`gate.mjs review --record`, which refuses a blocker without proof. [`vet`](../skills/vet/SKILL.md) has a
table of which kind of model should read what, and how deeply.

## How the skills work together

```mermaid
flowchart LR
  A[shape<br/>ask, then design] --> B[build<br/>test first]
  B --> C{gate.mjs run}
  C -- fails --> B
  C -- passes --> D[vet<br/>review the new diff]
  D -- findings --> B
  D -- same class returns --> A
  D -- 3 rounds --> O((owner decides))
  D -- approved --> M[merge]
  D -- class seen in 2 changes --> P[prune<br/>make it a check]
  P -.-> C
```

If you have other skill packs, `node scripts/doctor.mjs --dirs <skill folders>`, run in a clone of this
repository, lists clashes.

## Not covered

Requirements interviews beyond one round, tickets, deployment, rollback and monitoring. The gate reads
added lines and test results; it cannot see a weakened assertion or a wrong design. That is `vet`'s job.
`review` keeps count of who said what. It cannot prove that a named reviewer really looked.

## How this repository is checked

- Every pull request is judged by two gates in CI: `main`'s copy, which the branch cannot edit, and its own.
  Then every test runs.
- Each [release](https://github.com/vermaakarsh/entropy/releases) is made from a commit on `main` that GitHub
  shows as Verified, and its notes say what is still open.
- [CANON.md](../CANON.md) lists the rules and what holds each. [SCOPE.md](../SCOPE.md) says what stays out.
  [SOURCES.md](../SOURCES.md) says where the ideas came from.
