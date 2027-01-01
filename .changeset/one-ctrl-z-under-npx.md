---
"@omega/agent-harness": minor
"@omega/cli": patch
---

Fixed: Started through `npx`, or by a script that waits for it, one Ctrl-Z at a question gives the shell back, and `fg` returns to the question. Before, the terminal took nothing until a second Ctrl-Z. The terms of a subscription are asked anew after a stop, so nothing that was typed before it accepts them.
