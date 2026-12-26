---
"@omega/core": patch
"@omega/cli": patch
---

Changed: when the chat does not run a command or does not open a file, the model gets the reason in plain words, with what you can do yourself, so that its answer says the same. In JSON output this is the `reason` in the `content` of the tool result; its `error` stays as it was. A call that did not run no longer counts as a failure of the tool, and after your no the model gets no hint to try something else.
