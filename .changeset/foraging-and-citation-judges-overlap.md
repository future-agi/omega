---
"@omega/core": patch
---

Changed: the foraging organ's relevance judge and the support judge of `groundCitations` now run up to four calls at once instead of one at a time. Four is `OMEGA_FAN_OUT_DEFAULT_CONCURRENCY`, the fan-out default every Omega surface shares. A judge you supply can now receive up to four calls at the same time. The number of judge calls and the results are the same as before: findings with equal scent keep the search engine's order, the judge still goes to the first `maxJudgeCalls` citations the word check could not settle, in document order, `judgeCalls` still counts a failed call, and a failed call still keeps the word check's verdict. With a judge that takes 1.5 s, a forage over five results takes 3.0 s instead of 7.5 s, and grounding a report with 12 claims the word check cannot settle takes 4.5 s instead of 18.0 s.
