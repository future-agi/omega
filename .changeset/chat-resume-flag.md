---
"@omega/cli": patch
---

Fixed: `omega chat --resume` opens your last chat, the same as `omega chat --continue`. It was refused as an unknown flag. The words after `--resume` name a saved chat by its title, or in the full screen by its id too. When no chat has it, the full screen starts with a new chat and says so, and a script ends with 1. They are never sent as a prompt to another chat.
