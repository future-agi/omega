---
"@omega/cli": patch
---

Fixed: a chat with a Mistral key no longer sends a system message right after a tool's result, which Mistral's API refuses ("Unexpected role 'system' after role 'tool'"). The text is now at the end of that result.
