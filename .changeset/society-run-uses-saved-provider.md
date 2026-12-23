---
"@omega/cli": patch
---

Fixed: `omega society run` without `--model`, and with no backend saved in the chat config, now takes the saved provider that a plain `omega chat` uses. Before, it was refused with "no model to run on".
