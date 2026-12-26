---
"@omega/studio": patch
---

Fixed: Studio's chat shows a tool call that failed, with its error. With tool calls hidden, as they are until you turn them on, a reply after a failed tool said only "Done". Calls that worked, and calls you rejected, stay hidden.
