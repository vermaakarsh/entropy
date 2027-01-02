# entropy in detail

[What the gate holds](#what-the-gate-holds) · [What it fits](#what-it-fits) ·
[The programs](#the-programs) · [Planted bugs](#planted-bugs) · [Growth](#growth) · [Reviews in CI](#reviews-in-ci) ·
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

## What it fits

A dot is a "yes" to one of eight questions, without more setup than the table says.

**Languages.** Tried on a small project in each of the first four, with one change for every question; for the others,
the marks were tried one by one.

| | JavaScript, TypeScript | Python | Go | Rust | Java, Kotlin | C#, Swift | Ruby, PHP | Everything else |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| Finds a key or password in the change | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Finds your tests by itself | ✅ | ✅ | ✅ | ✅ | – | – | – | – |
| Counts tests that ran and were skipped | ✅ | ✅ | ✅ | ✅ | – | – | – | – |
| Notices a mark that turns a test off | ✅ | ✅ | ✅ | ✅ | ✅ | – | – | – |
| Finds your linter by itself | ✅ | ✅ | ✅ | ✅ | – | – | – | – |
| Fails when types or the build break | ✅ | ✅ | ✅ | ✅ | – | – | – | – |
| Notices a silenced lint or type | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | – | – |
| Runs the test of a fix on the old code | ✅ | ✅ | ✅ | – | – | – | – | – |
| **Dots** | **8** | **8** | **8** | **7** | **3** | **2** | **1** | **1** |

- Any language works with a command of your own in `gate.json`: a red command fails the change. The gate then says
  that it cannot count your tests.
- TypeScript and JavaScript linters are found through the scripts in `package.json`.
- Rust: the test of a fix is only found in a file of its own, such as `tests/`. For one inside the source file the gate
  warns `fix-without-test`, though there is one.

**Kinds of work.** This is our own judgement, for projects in one of the first four languages where the work allows it:

| | Libraries, command-line tools | Backend, APIs | Front end | Agents, prompts | Machine learning code | Data notebooks | Mobile apps | Infrastructure as code |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| Finds a key or password in the change | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Fails when one of your checks is red | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Notices dropped or skipped tests | ✅ | ✅ | ✅ | ✅ | ✅ | – | – | – |
| Notices checks being turned off | ✅ | ✅ | ✅ | ✅ | ✅ | – | – | – |
| Runs the test of a fix on the old code | ✅ | ✅ | ✅ | – | ✅ | – | – | – |
| Measures if a new version is better | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | – |
| Runs the old version with little extra setup | ✅ | – | ✅ | – | – | – | – | – |
| Can judge the result, not only the code | ✅ | ✅ | – | ✅ | – | – | – | – |
| **Dots** | **8** | **7** | **7** | **6** | **6** | **3** | **3** | **2** |

- **Backend:** the old version runs next to the new one, so give it a database of its own.
- **Agents and prompts:** `climb.mjs` compares two versions over a set of scored cases, several times each. It calls the
  model through your own command. A fix that only changes a prompt in a text file, such as `.md` or `.yaml`, is not tried
  on the old version.
- **Front end:** unit tests are counted, browser tests of Playwright and Cypress are not. Looks are for a person.
- **Machine learning:** the code is held like any other code. `climb.mjs` compares any number that a command prints, such
  as accuracy, but runs each version at least three times, so use a short evaluation, not a full training.
- **Notebooks:** keys in them are found. Tests and marks in them are not read, so keep logic in `.py` files.

## The programs

| Command | Answers | Exit codes |
| --- | --- | --- |
| `gate.mjs run` | Can this exact tree go to review? | 0 PASS, 1 FAIL, 2 could not decide, 3 a copy of the base is red as well |
| `gate.mjs review` | Is this exact tree approved, and what is open? | the same |
| `gate.mjs mutate [-- <test command>]` | Would a test notice a bug in the lines this change adds? | 0 it could look, whatever it found, 2 it could not |
| `climb.mjs <spec.json>` | Is this version better? | 0 KEEP, 1 REVERT, 2 INVALID, 3 INCONCLUSIVE |
| `climb.mjs grow -- <command with {n}>` | Does the cost grow faster than before? | 0 PASS, 1 FAIL, 2 INVALID, 3 INCONCLUSIVE |

Each `<file>.mjs` runs with `node`: from `.entropy/` in your project, or from `scripts/` in a clone of this
repository.

## Planted bugs

`gate.mjs mutate` takes the lines that your change adds or edits, committed or not. In each it plants one small bug, in a
private copy, and runs your tests. A bug that no test notices is shown with the line before and after. No model is
involved, and it cannot fail a change: some bugs make no difference, and only a person can tell.

- **Which command.** Name a quick one after `--`, such as `-- npx vitest run src/cart`. Without it, every test check in
  `gate.json` runs, once for each bug. It stops at 20 bugs or 10 minutes; `--max` and `--minutes` change that, and it says
  how many lines it left out.
- **Which bugs.** In every language: a limit off by one, a condition turned round, `and` for `or`, a call left out. And
  the slips that belong to one language:

  | | |
  |---|---|
  | JavaScript, TypeScript | `??` as `\|\|`, a lost `await`, sorting the caller's own list, `.sort()` without a rule |
  | Python | `if x` for `if x is not None`, `/` for `//`, a `range` one short, an error not raised |
  | Go | `return nil` for `return err`, a missing key taken for zero, a list shared instead of copied |
  | Rust | `..` for `..=`, sums that wrap round, `as` for `try_from`, a dropped error |

- **What it leaves alone.** Tests, generated files, text, comments, lines that log, wait or size something, and lines that
  delete, stop or start things. A file that is a link, or has lines of over 2,000 characters, is named and not tried.
- **When it knows better than to answer.** A bug that keeps the code from building counts as neither noticed nor missed.
  To tell the two apart, it first puts nonsense into the file, and trusts only a build check, or words such as
  `SyntaxError` in the output, that tells it so. If neither does, no bug in that file counts as noticed.
  If no test ever reads a file, it says so once. If the tests are red without a bug, before or after, the result is an error.
- **Take care.** Your tests run with broken code. If they reach a real database, a real account or files outside the
  project, a planted bug reaches them too. Point them at something disposable first.

Whether the software itself recovers when a service is gone or it is stopped halfway is another question. It needs a way
to break that project's own surroundings, so the skill `prove` asks for it.

## Growth

A small input hides a slow method. `climb.mjs grow` runs your command at size 1,000, 2,000, 4,000 and so on, until a run
takes half a second longer than one of size 1, or 10 million is reached. It does so in private copies of the base and of
your files as they are now, committed or not, and in turns.

- **What you write.** A small program that makes an input of the size it is given, and does the work once. It has to work
  from size 1 on. Keep it in a folder of its own, such as `bench/`, and name it by its path. If it is new, the old
  version gets it, with the new files beside it. What both versions have stays as it is in each: name your program itself,
  and the old one runs on the one side and the new one on the other. It says which files differed.
- **What fails.** If twice the input took twice as long, and now takes over 2.8 times as long, the change fails. All
  three repeats have to agree, or the answer is INCONCLUSIVE. A run of over 30 seconds fails as well, if the old version
  handled that size in a moment.
- **New code** has no earlier version. Name a limit then: `--at-most 1.5` allows sorting, and no loop within a loop.
- **Too quick to measure.** One time says nothing about growth, so nothing is inferred from it. A version that handles the
  largest size, a million or more, in under 50 ms passes, if something shows that it uses the size: up to there its
  growth does not matter. A new version that takes
  longer than the old one did for eight times as many items, and is steep by itself, fails. Anything else is INCONCLUSIVE.
- **What gets past it.** A path into your own checkout that is written inside the benchmark, or as `$HOME/…` in single
  quotes: both versions then run the same files, so reach the code by a relative path. In the command itself such a path
  is refused. A size your program does not use, which is INCONCLUSIVE at best. An input that is too kind, such as
  one already sorted: use the nastiest you can think of. Memory: only time is measured. A version that is ten times slower
  at every size but grows as before; `climb.mjs <spec.json>` is for that.
- **Settings.** `--from` and `--to` for the sizes, `--base`, and `setup` from `gate.json`.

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

If you have other skill packs, `node scripts/check-skills.mjs --clashes <skill folders>`, run in a clone of this
repository, lists clashes.

## Not covered

Requirements interviews beyond one round, tickets, deployment, rollback and monitoring. The gate reads
added lines and test results; it cannot see a weakened assertion or a wrong design. That is `vet`'s job.
`review` keeps count of who said what. It cannot prove that a named reviewer really looked.

## How this repository is checked

- Features go to `dev`; `main` gets only releases. Every pull request is judged by two gates in CI: the copy of the
  branch it goes to, which it cannot edit, and its own. Then every test runs.
- Each [release](https://github.com/vermaakarsh/entropy/releases) is made from a commit on `main` that GitHub
  shows as Verified, and its notes say what is still open.
- [CANON.md](../CANON.md) lists the rules and what holds each. [SCOPE.md](../SCOPE.md) says what stays out.
  [SOURCES.md](../SOURCES.md) says where the ideas came from.
