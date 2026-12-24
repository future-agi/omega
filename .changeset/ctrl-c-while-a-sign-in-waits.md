---
"@omega/cli": patch
---

Changed: Ctrl-C while `omega login`, `omega setup`, `omega mcp login` or a provider sign-in of `omega auth` waits for the browser, a pasted code or a device code now says that the login was cancelled and no sign-in was stored, and exits with code 130. Before, Omega ended without a word, on Windows with the status -1073741510, or with exit code 1 at the question for the code. Upgrade: a script that tells a cancelled sign-in from a failed one can check for exit code 130.
