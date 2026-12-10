---
"@omega/core": minor
---

Changed: `agent`'s `instructions` option also takes a function that returns the instructions, called once per run.

<!-- api-compatible: @omega/core#DefineAgentOptions.instructions - the type widened from a string to a string or a function that returns one, so every agent that passed a string still type-checks -->
