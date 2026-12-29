---
"@omega/agent-harness": patch
---

Fixed: with `writeGuard: true`, a yes from the user covers the arguments the agent told them, not only the ids. Every argument the agent's message states as `name: value` must have exactly that value in the call, nested values and flags included, and a stated argument that the tool's input schema lists and the call leaves out refuses it. An argument told in other words or in a table needs its value somewhere in the message, but is not tied to its parameter. The guard is stricter than before: a call is refused when the message leaves out one of its arguments, rewords a stated value (`$20` for `20`) or states two calls of the same tool with different values. The refusal asks the agent to state the one call as `name: value` and wait for the user's yes.
