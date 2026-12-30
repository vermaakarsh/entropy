# Releasing entropy

`main` is what plugin users get, so it changes only with a release. Work happens on `dev`.

`git config user.email` must end in `@users.noreply.github.com`, because the address in a commit becomes public with it.

For every release, here for version 0.11.0:

1. On `dev`, set the version in `package.json` and `.claude-plugin/plugin.json`. Without a new number, installed plugins
   are not offered the update.
2. Open a pull request from `dev` to `main`. When CI passes, merge it with a merge commit, not a squash: then both
   branches keep the same history.
   `gh pr merge NUMBER --merge --author-email "$(git config user.email)"`
3. Wait until CI passes on `main`, then publish. Say what is new, how to update, and what is still open:
   `gh release create v0.11.0 --target main --title "entropy v0.11.0" --notes-file notes.md`
   A release and its tag cannot be changed afterwards.
4. Bring `dev` up to date: `git switch dev && git pull origin main && git push`.
5. Check it as a user would: `/plugin marketplace update entropy`, then `/plugin update entropy@entropy`.
