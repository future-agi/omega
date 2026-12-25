---
"@omega/core": patch
---

Fixed: in an agent's run, a tool that returns nothing no longer ends the run after it has done its work. Its result is `null`. A result that JSON cannot write, such as a BigInt or an object that contains itself, also ended the run; it is now a failed tool call whose error says that the tool ran, and the run goes on, also when a middleware reads the result first; a hook that throws still ends the run. The MCP tool server answers such a call the same way. When a middleware answers a call without running the tool and gives a value JSON cannot write, the error says that the tool did not run. When `projectResultForModel` returns one, the model reads that the projection failed. A workflow whose tool step returns such a value still fails.

Upgrade: tools of `@omega/core` that return JSON values, dates or class instances behave as before. When a tool returns nothing, its `projectResultForModel` now gets `null`; it got `undefined`. Code that caught the run's error to notice a result it could not send finds it in `toolResults` now, with `ok: false`.
