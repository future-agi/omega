---
"@omega/cli": patch
---

Fixed: `omega chat` finds the cause in a very large, damaged error reply at once. For a reply with text that never ends, such as a string that is not closed, that search could take minutes, and Ctrl-C did nothing until it was done. A reply that is one very long run without spaces can still take long, while keys are looked for in it.
