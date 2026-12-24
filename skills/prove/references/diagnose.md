# Tight-loop diagnosis

1. Reproduce the failure with one command. If you cannot, the verdict is `INCONCLUSIVE`.
2. Make the loop cheap: one test, one fixture, one process.
3. Redact secrets, tokens, cookies, and personal data from logs and pastes before they leave the machine.
4. Look up past decisions before calling behavior wrong. It may have been chosen.
5. Change one variable. Re-run the same command.
6. Before calling a cause found, show the failure with the cause present and repeated passes with
   it removed. "The machine was busy" and "environment problem" are claims like any other.
7. List every other caller, view and input form that reaches the same fault, and test each. Fixing
   one path of several is among the most common ways a fix fails review.
8. Never rerun a flaky test until it is green. Measure how often it fails, then find out why.
9. Keep the reproducing command in the final report with its exit code.
