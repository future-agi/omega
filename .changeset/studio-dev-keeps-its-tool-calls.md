---
"@omega/studio": patch
"@omega/studio-protocol": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: `omega dev` keeps a journal of the tool calls by itself, as `omega serve` does. When it is killed or crashes in the middle of a payment or a mail and you press Continue, the run stops at that call and says that its outcome is not known, in place of sending it a second time. A tool that declares `annotations: { readOnly: true }` or `idempotent: true` runs again, so declare it on your lookups. Studio still asks before a step that was cut off runs again. After an ordinary stop (Ctrl+C), and for a run that began before the journal was kept, a yes sends the call again. **Retry this step** and **Replay** still run the step again: each is a run of its own. The journal is in `.omega/studio/tool-journal`; a journal your project sets itself, and `OMEGA_TOOL_JOURNAL_DIR`, come first (an empty value keeps none).
