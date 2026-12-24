---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a society runs every part of a plan that is work of its own. Before, a part whose sentence was almost the same as an earlier one was dropped, so "count the orders of the store in Lyon", "... in Porto", "... in Turin" ran only once and the run was still reported as completed. Parts written in Japanese, Russian, Arabic or any other script than a-z were all taken for the same part. Now two parts are the same only when they match word for word and sign for sign: another name, number, sign, region, file, language, member, success criterion or dependency makes another part, so grade A and grade A- are two. What does not count is case, spacing, bold, quotes or brackets round one word, the hyphen in `front-end`, and a full stop, comma, colon, semicolon or `!!` after a word, and a success criterion that says only that the part itself is done, such as `<id> is done` or `<id> completed successfully`. The same holds for the lanes of `delegate_to_society`.

Fixed: a part that is a repeat and is left out is named, with its text and the part that runs for both, in `decompositionDiagnostics` and in an `agent.society.decision` event of type `society-part-left-out`. A part that waits for a left-out one now waits for the part that runs in its place; before, it did not wait.

Changed: the same command can make many more model calls and cost more. A plan whose parts differ by a word or a number could run only one of them, when the sentences were long, and now runs them all: with 40 such parts in long sentences, `omega society run` made 3 model calls in 1.9.0 and makes 43 now. With short sentences, 1.9.0 ran some of the parts.
Upgrade: set a budget where the cost matters. `omega society run` stops at `--token-budget <n>` or `--cost-budget-usd <usd>`, and `omega chat` at `--max-budget-usd <usd>`. In code, `termination.maxSubtaskRuns` of `runSociety` (20 unless set) bounds the parts that run. In `@omega/core`, `dedupeSubtasksByObjective` keeps such parts too, and reads `owner` and `dependsOn` when they are given.
