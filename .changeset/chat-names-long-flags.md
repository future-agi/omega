---
"@omega/cli": patch
---

Changed: `omega chat` says on stderr that it has no `-b`, `-m`, `-s` or `-w`, and names the flag to write: `--backend`, `--model`, `--session` or `--workspace`. As before, such a letter is left out and a word after it is part of the message, so `omega chat -m gpt-5 "hi"` sends "gpt-5 hi" to the usual model.
