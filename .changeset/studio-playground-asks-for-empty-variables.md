---
"@omega/studio-ui": patch
---

Fixed: Prompt Playground sends nothing while a variable of the prompt has no value. It sent the prompt with the braces in it, and the call was paid. Run now names the empty variables and puts the cursor in the first one; "Send with the braces" sends the prompt as it is written. A value that was typed and taken away again counts as empty; it was sent as nothing.
