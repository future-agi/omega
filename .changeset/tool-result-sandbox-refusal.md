---
"@omega/core": patch
---
Fixed: the metadata of a failed tool result now says whether the call ran. For Omega's own tools, `sandboxRefusal` is `"before_run"` when the sandbox stopped the call and `"after_run"` when it objected to a command that had already run. `runtimeToolCallRefused` marks a call that a `beforeTool` middleware refused.
