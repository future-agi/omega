---
"@omega/cli": patch
---

Fixed: `omega society run` without `--model`, and with no backend saved in the chat config, now takes the provider that a plain `omega chat` uses: a saved one, or the environment key you said yes to in the chat. Before, it was refused with "no model to run on".
