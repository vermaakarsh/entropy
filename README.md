# entropy

Four engineering skills, and plain programs that hold them.
Any language, any coding agent. Node `>= 20`, no dependencies, no model needed.

**Status: v0.10 pilot.** The programs are tested. Whether the skill text makes an agent
work better has not been measured; see [evals/README.md](evals/README.md).

| Skill | Job |
| --- | --- |
| [`shape`](skills/shape/SKILL.md) | Ask the owner a few questions, then settle types, states and seams |
| [`prove`](skills/prove/SKILL.md) | Try to falsify a claim: real use, tests, diagnosis, measured gains |
| [`vet`](skills/vet/SKILL.md) | Review a pull request in rounds that converge |
| [`prune`](skills/prune/SKILL.md) | On request only: remove waste, and turn a repeated mistake into a check |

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

## Start (5 minutes)

**The skills.** In Claude Code:

```
/plugin marketplace add vermaakarsh/entropy
/plugin install entropy@entropy
```

In another agent, copy the four folders in `skills/` to where it looks for skills.

**The programs.** Each project gets its own copy, so CI has it too. With the plugin, ask your agent to
add the entropy gate to the project. Without it:

```bash
git clone --depth 1 https://github.com/vermaakarsh/entropy ../entropy
node ../entropy/scripts/gate.mjs init    # writes .entropy/ and two lines in .gitattributes
git add .entropy .gitattributes && git commit -m "Add the gate"
node .entropy/gate.mjs run
```

Read `gate.json` once: `init` guesses the checks from committed files. Until CI or a hook runs the
gate, it warns `unwired`.

Once that has landed, run the **target branch's** copy in CI, so that a branch cannot replace its own judge:

```yaml
- uses: actions/checkout@v4   # pin this to a commit
  with: { fetch-depth: 0, ref: "${{ github.event.pull_request.head.sha }}" }
- env: { TARGET: "${{ github.base_ref }}" }
  run: |
    mkdir -p "$RUNNER_TEMP/judge"
    git archive "origin/$TARGET" .entropy | tar -x -C "$RUNNER_TEMP/judge"
    node "$RUNNER_TEMP/judge/.entropy/gate.mjs" run --base "origin/$TARGET"
    node "$RUNNER_TEMP/judge/.entropy/gate.mjs" review --base "origin/$TARGET"   # once you use vet
```

Then make the check required on your host. A file in a repository cannot do that for you.
If you have other skill packs, `node scripts/doctor.mjs --dirs <skill folders>`, run in a clone of this
repository, lists clashes.

## The programs

| Command | Answers | Exit codes |
| --- | --- | --- |
| `gate.mjs run` | Can this exact tree go to review? | 0 PASS, 1 FAIL, 2 could not decide, 3 a copy of the base is red as well |
| `gate.mjs review` | Is this exact tree approved, and what is open? | the same |
| `climb.mjs <spec.json>` | Is this version better? | 0 KEEP, 1 REVERT, 2 INVALID, 3 INCONCLUSIVE |

What `gate.mjs run` holds, with no setting to turn it off:

- It finds the base and uses the **base's** rules. Rules the branch adds run too.
- It scans committed, uncommitted and untracked lines, and secrets in any commit on the branch, also in
  files that `.gitattributes` hides from diffs. It cannot search binary files or those over 50 MB, and
  says how many there are. A value
  under a name such as `token` is reported unless it is clearly words, a reference or a version; add a
  harmless one to `known_safe`. In a lockfile such a name may be a package, so only known key formats
  count there. What looks like a label is missed: a secret made only of plain words, one
  in another script such as Chinese or Cyrillic, a token of words with a number set apart
  (`blue-orange-77`), and 1 in 10 random values of 8 small letters.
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

Your own rules go in `gate.json` under `rules`, each with a `bad` and a `good` example. The gate
refuses a rule that fails its own proof. See [`prune`](skills/prune/SKILL.md).

## Using a model

Nothing here calls one. To hear a second opinion, set `"advisor": ["your-command"]` in `gate.json`
and run `gate.mjs run --advise`. It gets the report as JSON on stdin and its words are printed under
the result. It cannot change the result. Findings written by a model go through
`gate.mjs review --record`, which refuses a blocker without proof. [`vet`](skills/vet/SKILL.md) has a
table of which kind of model should read what, and how deeply.

## Not covered

Requirements interviews beyond one round, tickets, deployment, rollback and monitoring. The gate reads
added lines and test results; it cannot see a weakened assertion or a wrong design. That is `vet`'s job.
`review` keeps count of who said what. It cannot prove that a named reviewer really looked.

## Work on this repo

```bash
npm test
node scripts/check-skills.mjs
node scripts/gate.mjs run
```

[CANON.md](CANON.md) lists the rules and what holds each. [SCOPE.md](SCOPE.md) says what stays out.
[SOURCES.md](SOURCES.md) says where the ideas came from. MIT, see [LICENSE](LICENSE).
