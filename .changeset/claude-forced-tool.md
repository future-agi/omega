---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Anthropic's Messages API, a request that forces a tool (`toolChoice: "required"`, or a named tool) no longer ends with a 400 on Claude Opus 5.5 and 5.6, Sonnet 5.5 and 5.6, and Fable 5.1 and 5.2, which take no forced tool. Omega offers the tool instead. When the reply calls none, the response and the run's `metadata` say so in `toolChoiceNotMet`. In the full screen, a question that needs an exact count no longer fails for this reason.
