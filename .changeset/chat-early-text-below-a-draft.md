---
"@omega/cli": patch
---

Fixed: text typed after `omega chat` is launched stays apart from a saved draft. If the unsent draft of an earlier run comes back, the early text goes on its own line below it, and Enter sends or runs nothing until the message box has been on screen. When no question comes first, a line typed with Enter is sent as soon as the chat is ready. A paste that the terminal marks is only inserted while Omega loads, also when it ends with a line break.
