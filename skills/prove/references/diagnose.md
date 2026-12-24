# Tight-loop diagnosis

1. Reproduce the failure with one command. If you cannot, the verdict is `INCONCLUSIVE`.
2. Make the loop cheap: one test, one fixture, one process.
3. Redact secrets, tokens, cookies, and personal data from logs and pastes before they leave the machine.
4. Change one variable. Re-run the same command.
5. If two fixes that share a premise fail, attack the premise.
6. Keep the reproducing command in the final report with its exit code.
