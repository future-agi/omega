---
"@omega/core": minor
---

Changed: on a model route that takes no output limit, such as a ChatGPT sign-in, a run no longer tries the model call that picks among recalled memories. That call is always limited, so the route refused it before sending every time. The recalled list is the same as before, and the run records why in `metadata.memorySelectionSkipped` with the new code `output_limit_unsupported`.

Upgrade: nothing to do, unless you match every `AgentMemorySelectionSkipCode`; then add the new code.
