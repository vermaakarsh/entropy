---
name: shape
description: Settle what to build and how it is structured before production code exists. Asks the owner a few questions with recommended answers, then names types, states and module seams. Use when starting a feature, designing architecture, or trying a throwaway prototype.
license: MIT
---

# Shape

Single job: agree the goal, then decide structure, before production code exists.

## 1. Look first

If the work is small, easy to undo and touches nothing in the list below, say so in a line and
go build it. Otherwise read the code, its docs and past decisions, including any product, design or security notes.
Never ask what the repository, a command or a quick throwaway prototype can answer.

## 2. Ask, then wait

Send **one** message: the goal in your own words, then at most five numbered questions.
Give each question its options, your recommended answer, and what each option lets through.
Ask only what the owner alone can decide:

- What result would show this worked? What must not get worse? When do we stop?
- Does it delete or rewrite someone's data, or change what users see?
- Does it touch money, law, access or a security boundary?
- Does it add a dependency, a service or a stored format?
- Is it hard to undo, or does it conflict with an earlier decision?

Write no production code until the answers arrive. Only when you were told that nobody will
answer, take your recommendations and list each one as an open decision in the pull request, where the owner
accepts or rejects it before merge. Never record an answer nobody gave.

## 3. Shape

1. Compare two real alternatives and doing nothing. State what each costs.
2. Name the domain types and the states they may occupy.
3. Draw module boundaries as deep modules: a small interface hiding a large implementation.
4. Make illegal states unrepresentable at type and constructor boundaries.
5. Prefer a state machine over scattered booleans when transitions matter.
6. Define each limit or contract once. If two layers must hold it, plan a test that compares them.
7. For every new part, name the line of the goal that needs it. No line, no part.

Discard the throwaway prototype before production code.

## Anti-jobs

- Do not implement the full feature, open tickets or write a project plan.
- Do not do verification or falsification of the result here. That is a different job.
- Do not ask in several rounds, or ask permission for what can be undone.

## Done

Hand over this block, with no empty line:

```
Goal:                 Works when:
Must not get worse:   Stop when:
Types and states:     Seams:
Decisions:            question | proposed | answer
```
