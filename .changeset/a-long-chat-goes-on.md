---
"@omega/core": minor
"@omega/cli": minor
"@omega/model-provider-adapter": minor
---

Added: a chat with broken history goes on. Content that is null, tool arguments saved as text and calls without a result no longer make the provider refuse every later turn: what can be read is sent, with a short note in the place of the rest. A chat that a model refuses for its length is shortened and asked once more. A provider that keeps the conversation itself says so with `holdsConversation`, and its messages are left as they are.

A headless turn tells the model at 75% and at 90% of its turn limit how many turns are left. A turn that was stopped names the files it changed and its last commands, and `--json` has them in `stoppedTurn`. On a host that cannot hold a network rule, the built-in search still runs, with the programs of the system folders only.

<!-- api-compatible: @omega/core#ModelProviderDeclaration - one more optional field, holdsConversation; every existing declaration compiles and means the same -->
