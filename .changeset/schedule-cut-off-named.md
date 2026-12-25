---
"@omega/cli": patch
---

Fixed: a scheduled run whose window was killed or whose terminal was closed is named with its prompt by the next chat window you open. So is one that still waited its turn when you closed the chat. Script starts (`--json`, a prompt argument, a pipe) leave the notice for you.
