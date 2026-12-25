---
"@omega/cli": patch
---

Fixed: `omega chat` said that a command "did not run" and that "nothing was changed" when it had run and a protected path had changed meanwhile. A successful `git push` was shown so on computers without command isolation, and the model was told that it had failed. The command now keeps its output and exit code, with one more line that names the path. With `--json` such a call still has `ok: false` and an `error` that names the protected path.
