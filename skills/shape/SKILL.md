---
name: shape
description: Settle what to build and how it is structured before production code exists. Asks the owner a few questions with recommended answers, then names types, states and module seams. Use when starting a feature, designing architecture, or trying a throwaway prototype.
license: MIT
---

# Shape

Single job: agree the goal, then decide structure, before production code exists.

## 1. Look first

If the work is small, easy to undo and touches nothing in the list below, say so in a line and
go build it: no question, no waiting. Otherwise read the code, its docs and past decisions, including any product,
design or security notes.
Never ask what the repository, a command or a quick throwaway prototype can answer.

## 2. Ask, then wait

Send **one** message: the goal in your own words, then at most five numbered questions.
Give each question its options, your recommended answer, and what each option lets through.
First picture it a year from now, in use and gone wrong. Who was harmed or surprised? What could not be taken back?
What did it cost when it was wrong in one direction, and in the other? Then ask only what the owner alone can decide:

- What result would show this worked, and what has it to beat: today's way, or a simple rule? What must not get
  worse? When do we stop?
- What happens with each answer it gives, and which mistake costs more?
- Whose data or work does it touch? May we use it or pass it on, and are those people told?
- Does it delete or rewrite someone's data, or change what users see?
- Does it touch money, law, access or a security boundary?
- Does it add a dependency, a service or a stored format?
- Is it hard to undo, or does it conflict with an earlier decision?

Write no production code until the answers arrive. Only when you were told that nobody will
answer, take your recommendations and list each one as an open decision in the pull request, where the owner
accepts or rejects it before merge. Never record an answer nobody gave.

When an answer will settle later questions too, offer to add it to the project's design notes, in the owner's
words. If two of the goals can conflict, ask which one wins, and offer to note that as well.

## 3. Shape

1. Start from the data: what it is, how large it can get, and what is done to it most. Choose the structure for
   that, and the code follows. Multiply it out: items, cost of each, how often. If that takes more than a tenth
   of the time or memory there is, plan to watch the cost grow: `climb.mjs grow` doubles the input.
2. Compare two real alternatives and doing nothing. State what each costs.
3. Name the domain types and the states they may occupy.
4. Pick the plainest form the code base already reads well in. By default, plain data and functions. An object,
   where state must keep a rule true from one call to the next. A plain loop in place of a chain of small
   functions, where it stops early, carries several values, or was measured to matter.
5. Draw module boundaries as deep modules: a small interface hiding a large implementation.
6. Make illegal states unrepresentable at type and constructor boundaries.
7. Prefer a state machine over scattered booleans when transitions matter.
8. Define each limit or contract once. If two layers must hold it, plan a test that compares them.
9. For every new part, name the line of the goal that needs it. No line, no part.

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
