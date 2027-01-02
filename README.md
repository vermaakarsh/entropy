![entropy: broken tiles drift in from the left, meet one glowing gate, and stand in a clean grid on the right](assets/banner.png)

# entropy

[![check](https://github.com/vermaakarsh/entropy/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/vermaakarsh/entropy/actions/workflows/check.yml?query=branch%3Amain)
[![release](https://img.shields.io/github/v/release/vermaakarsh/entropy)](https://github.com/vermaakarsh/entropy/releases/latest)
[![license](https://img.shields.io/github/license/vermaakarsh/entropy)](LICENSE)

**Keeps code written by AI agents from slowly falling apart.**

A **gate** that checks every change before it is merged: plain programs, no AI in them. And four **skills** that
guide your coding agent while it designs, tests and reviews.

## Where it fits in a pull request

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 420, "rankSpacing": 35}}}%%
flowchart TD
  A["You or your agent write the change<br/><b>entropy helps here:</b> skills shape and prove"] --> B["You check it before you push<br/><b>entropy helps here:</b> the gate, on your machine"]
  B -- passes --> C["Open the pull request"]
  C --> D["CI runs<br/><b>entropy helps here:</b> the gate again, as a required check"]
  D -- passes --> E["Someone reviews<br/><b>entropy helps here:</b> skill vet"]
  E -- approved --> F["You merge"]
  B -- fails --> A
  D -- fails --> A
  E -- findings --> A
  classDef entropy fill:#f5a524,stroke:#b45309,color:#1c1917
  class A,B,D,E entropy
```

The gate compares your branch with the one it will merge into:

| A change that… | Result |
|---|---|
| adds a password or key | ❌ fails |
| runs fewer tests than before, skipped ones counted | ❌ fails, unless a commit says why |
| has a failing test, lint or build | ❌ fails |
| turns off a test, lint or type without a reason | ❌ fails |
| edits the gate's own rules | is still judged by the old ones |

## What it fits

<p>
<img src="assets/languages.svg" width="410" alt="Languages, out of 8: JavaScript, TypeScript 8, Python 8, Go 8, Rust 7, Java, Kotlin 3, C#, Swift 2, Ruby, PHP 1, Everything else 1">
<img src="assets/work.svg" width="410" alt="Kinds of work, out of 8: Libraries, command-line tools 8, Backend, APIs 7, Front end 7, Agents, prompts 6, Machine learning code 6, Data notebooks 3, Mobile apps 3, Infrastructure as code 2">
</p>

Each dot is one of eight things that entropy does there. [The lists behind the dots](docs/details.md#what-it-fits)
say which. The four skills work with any language.

## Install

You need git and Node 20 or later. There are no other dependencies.

**1. The skills,** once on your machine. Paste this into a terminal, then restart Claude Code:

```sh
claude plugin marketplace add vermaakarsh/entropy
claude plugin install entropy@entropy
```

Or inside Claude Code, where each command has to be sent on its own. First this one:

```
/plugin marketplace add vermaakarsh/entropy
```

When it is done, this one:

```
/plugin install entropy@entropy
```

For another agent, copy the four folders in [`skills/`](skills) to where it looks for skills.

**2. The gate,** once in each project. Ask your agent to *add the entropy gate to this project*, or do it yourself
from the project's folder:

```sh
git clone --depth 1 https://github.com/vermaakarsh/entropy ../entropy
node ../entropy/scripts/gate.mjs init
git add .entropy .gitattributes
git commit -m "Add the gate"
```

Then read `.entropy/gate.json`: `init` finds your tests and linters by itself, and may have missed one. It knows
JavaScript and TypeScript, Python, Go and Rust. For anything else, write the command in there.

**3. The gate in CI.** Once step 2 is on your main branch, add `.github/workflows/entropy.yml`:

```yaml
name: entropy
on: pull_request
permissions: { contents: read }
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4   # better: pin this to a commit
        with: { fetch-depth: 0, ref: "${{ github.event.pull_request.head.sha }}" }
      # Install here what your tests need.
      - env: { TARGET: "${{ github.base_ref }}" }
        run: |
          mkdir -p "$RUNNER_TEMP/judge"
          git archive "origin/$TARGET" .entropy | tar -x -C "$RUNNER_TEMP/judge"
          node "$RUNNER_TEMP/judge/.entropy/gate.mjs" run --base "origin/$TARGET"
```

It runs the main branch's copy of the gate, so a pull request cannot change its own judge. Last, make the check
`gate` required in the settings of your repository.

## Use

**The gate,** before you open a pull request:

```sh
node .entropy/gate.mjs run
```

This is what it says, shortened, when a change adds a key and drops a test:

```
  PASS       test: 2 ran, 0 skipped, base ran 3
  FINDING cart.js:2 [aws-access-key] secret: aws-access-key
          fix: Remove the value, rotate it, and read it from the environment …
  FINDING [tests-dropped] test ran 2 tests and skipped 0, the base ran 3 and skipped 0
          fix: Restore the tests, or say why in a commit line `Tests-Removed: …`
gate: FAIL (aws-access-key) head=2d6cc6e6b7e2 base=main@f720aeb tree=90133858c3c3
```

**Do your tests notice bugs?** Plant some and see:

```sh
node .entropy/gate.mjs mutate -- npm test
```

It breaks the lines your change adds, one at a time and in a private copy, and runs your tests on each:

```
  NOT NOTICED src/age.js:2  >= became >
      was  return age >= 18;
      now  return age > 18;
```

No test failed on that, so a test for exactly 18 is missing. It only asks, and never fails a change.
[How it works](docs/details.md#planted-bugs), and when not to use it.

**Does it stay fast when the data grows?** Name a command that does the work for `{n}` items:

```sh
node .entropy/climb.mjs grow -- node bench/unique.mjs {n}
```

It doubles the size, on the old version and on yours, and compares how the time grows:

```
  before  n^0.95   2048000: 0.09 s   4096000: 0.17 s   8192000: 0.34 s
  now     n^1.97   4000: 0.04 s   8000: 0.15 s   16000: 0.59 s
growth: FAIL (twice the input takes 3.9 times as long, before it was 1.9 times as long)
```

Here a list had taken the place of a set. [How it decides](docs/details.md#growth)

**The skills,** by asking your agent:

| When | Say | It |
|---|---|---|
| before you build | *shape this feature* | asks you a few questions, then settles the design |
| while you build | *prove that this works* | tries to show that it does not, by running it |
| before you merge | *vet this pull request* | reviews in rounds, and asks you after three |
| when code piles up | `/entropy:prune` | removes waste, and turns a repeated mistake into a check |

## Update and uninstall

**Update** the skills in a terminal, then restart Claude Code:

```sh
claude plugin marketplace update entropy
claude plugin update entropy@entropy
```

Then update the gate in each project. Your `gate.json` stays as it is:

```bash
git -C ../entropy pull
cp ../entropy/scripts/{gate,rules,review,climb,mutate}.mjs .entropy/
git commit -m "Update the gate" .entropy
```

CI uses the new gate once that is on your main branch.

**Uninstall** with `claude plugin uninstall entropy@entropy`. In a project, delete `.entropy/`, its workflow, and its lines
in `.gitattributes`.

## Against AI slop, from start to end

entropy works at the start: it keeps slop out of your code before it is merged.
[Janitor](https://github.com/vermaakarsh/janitor) works at the end: it clears what coding agents leave behind on your Mac.

## About me

I am [Akarsh](https://github.com/vermaakarsh). I build software, and write about architecture, data and AI at
[vakarsh.in](https://vakarsh.in/). [My other projects](https://github.com/vermaakarsh#projects-and-teaching)

---

This is an early version, tested on macOS and Linux but not on Windows. The programs are tested; whether the skills
make an agent work better has [not been measured yet](evals/README.md).

[How it decides, what gets past it, and all details](docs/details.md) ·
[Releases](https://github.com/vermaakarsh/entropy/releases) · [Questions and ideas](https://github.com/vermaakarsh/entropy/issues) ·
[Contributing](CONTRIBUTING.md) ·
[Security](SECURITY.md) · [MIT licence](LICENSE)
