# Sources

Where the ideas came from, and what was taken. Everything is restated in our own words.
Read on 24 December 2026.

| Source | Taken |
| --- | --- |
| Boris Cherny, [How I use Claude Code today](https://x.com/bcherny/status/2135821781680509089), 12 posts with replies, a video and a [shared session](https://claude.ai/code/cshk_01VZTty5FLrbx8apND1fHQ1ZV71VoPrsZAZu2qhLPSMsGz) | A `verify` recipe near the code; outcomes, not steps; written product, design and threat notes; explaining a design by following one example |
| @m4lkxx, "Claude Code Field Notes", two infographic pages on that thread | Numbered questions in one message, each with a recommended answer. A summary by a third party; the thread was used where they differ |
| [How the Claude Code team does code review](https://claude.dev/blog/solving-code-review-at-anthropic/) | A cap of three rounds, re-reading only the new diff, naming the class, no repeats, an answer for every finding, approval tied to a commit |
| [How the team thinks about verification](https://claude.dev/blog/how-the-claude-code-team-thinks-about-verification/) | A change cannot edit its own check; a pattern seen in two pull requests becomes a rule |
| [Shipping with Claude Code](https://claude.dev/blog/the-work-after-you-open-a-pr/), [Our PRs doubled](https://claude.dev/blog/our-prs-doubled-every-45-days/) | Stop after three failed rounds; judge review by outcomes, not comments |
| Lauren Tan: [poteto.fyi](https://poteto.fyi/en/) and [pstack](https://github.com/cursor/plugins) | Programs decide state, models only help resolve it; fix the environment, not the contributor. No single tool of theirs with a model switch was found; `--advise` is our own form of the idea. pstack gives each role a model and a reasoning level, reviews with a panel of several vendors, and moves all levels with one budget; the table in `vet` keeps the roles and leaves the names out |
| [mattpocock/skills](https://github.com/mattpocock/skills) | Test anti-patterns, two review axes, deep modules, a scope file with an observed-failure bar |
| [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill), seen through the [super-board maps](https://erictechpro.github.io/super-board/security-audit/) | Findings checked against a schema by a plain script; no boundary, no finding. Only the map's labels were read |
| The owner's design record, hill-climbing notes and private engineering records | The failures behind most checks here: hand-typed results, tests that cannot fail, twelve-round reviews, scores against self-written labels. Reworded, with no code, names or data |

## Numbers in the text

- Three clean runs still allow a 63% failure rate: the one-sided 95% bound, `1 - 0.05^(1/3)`.
- The `climb.mjs` bound uses Student's t, checked in the tests against the published 2.920 for two degrees of freedom.
