---
name: prove
description: Falsify engineering claims by running them. Covers real end-to-end checks, vertical-slice TDD, tight-loop bug diagnosis, and measuring whether a tweak to code, a prompt, an agent harness or a model is truly better. Emit VERIFIED, NOT VERIFIED, or INCONCLUSIVE.
license: MIT
---

# Prove

Single job: try to falsify a claim about behavior.

## Verdicts

Every verification ends in exactly one of: `VERIFIED`, `NOT VERIFIED`, `INCONCLUSIVE`.
`VERIFIED` requires a command that ran and an observed result. Inspection, a compile, a
worker's "done" and exit code 0 from an agent are claims, not verdicts.
`INCONCLUSIVE` names what is missing. A skipped or unrun check is NOT RUN, never a pass.

## Run the real thing

Tests on tidy data do not show that real use works. Before calling a change done:

1. Follow the repo's own `verify` recipe, the one nearest the files you touched. If there is
   none, write one: how to start it, how to tell it is up, the user's path through it.
2. Take the path the user took, through the same entry point, with data shaped like real data.
3. Try to break it: odd or huge input, stopping halfway, the same action twice, the feature off. Take away what it
   needs, such as the network or the database, then give it back: does it say so, and does it recover?
4. Read the result back from where it is stored. "Saved" on screen is a claim.
5. Report the commands and what they showed. If it did not start, give the error.

## TDD

Work in vertical slices: one failing behavioral test, then the smallest change that passes it.
A test for a fix counts only after it failed on the old code. Name the commit `fix: ...` and the
gate replays its tests on the code just before it, and warns if none fails there.
Work out the expected value by hand or from an outside source, before seeing the output.
Banned anti-patterns:

- **implementation-coupled** — asserts internals, private methods, or mock call order
- **tautological** — recomputes the expected value the way the code does
- **mock drift** — the double returns behavior the real dependency never would
- **vacuously true** — passes on an empty fixture or because nothing ran

Never weaken a test to make it pass.

Then ask whether the tests would notice a bug: `node .entropy/gate.mjs mutate -- <quick test command>` plants some in the
lines you changed. For each that no test noticed, add the missing case, or say why it makes no difference. Do not
write a test that only repeats the code to silence it. Run it only where the tests reach nothing real.

## Diagnosis

On a bug, follow [references/diagnose.md](references/diagnose.md).

## Is it better?

A claim that something improved (speed, size, quality, a prompt, a harness, a model) goes
through `node .entropy/climb.mjs`, which measures both versions itself and answers KEEP, REVERT,
INCONCLUSIVE or INVALID. Read [references/improve.md](references/improve.md) first.
If the project has no `.entropy/`, ask the owner whether to add it. With the plugin the program lies in
`../../scripts/`, seen from this skill's folder: run `node <that folder>/gate.mjs init` in the project.
A copied skill needs a clone of `github.com/vermaakarsh/entropy` for that.

Where the input can get large, also ask how the cost grows: `node .entropy/climb.mjs grow -- <command with {n}>`
doubles the size on the old and the new version. For new code add `--at-most 1.5`. Feed it the nastiest input you can
think of, not a tidy one.

## Attack the Premise

If two fixes that share a premise both fail the same gate, stop patching and test the premise directly.

## Anti-jobs

- Never declare a change done from reading the diff, or treat a green compile as proof.
- Never call a failure flaky or environmental until changing only that factor flips the result.
- Never aim a destructive test at anything you have not shown to be disposable.
