---
"@omega/cli": patch
---

Fixed: in line mode (`omega chat --no-tui`), the model is told the approval mode that is on after `/mode`, a permission profile or `/model`. Before, it kept reading the mode the chat started with, while plan mode refused every write. After `/model`, and after Omega went back to the earlier default model, it also reads the session's working directory and tools again, which were missing from its instructions.
