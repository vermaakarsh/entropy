# Custom `invocation:` frontmatter key

Rejected. Standard Agent Skills harnesses ignore or reject unknown keys.
Invocation class uses allowlisted `disable-model-invocation: true` on `prune`
only, paired with `agents/openai.yaml` `policy.allow_implicit_invocation: false`.
Safety does not depend on the flag: `prune` still requires an explicit user
request before deleting anything.
