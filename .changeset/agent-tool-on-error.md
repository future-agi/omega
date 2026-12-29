---
"@omega/core": minor
---

Added: `createAgentTool` takes `onError`, a function called with the reason when a delegated call fails, such as a missing provider, a time limit or a wrong `selectOutput`. Before, both the model and the program saw only `Agent tool failed.`. The model still sees only that. A `mapInput` that returns nothing is now named in the reason too.

Upgrade: nothing to change in a program on `@omega/core`. The option is optional, and a tool without it fails as before.
