---
"@omega/cli": patch
---

Fixed: after an ordinary search such as `grep "export .* from" src/index.ts`, or after Omega had written a `.gitignore`, every later command of the message asked again, also one you had allowed for the chat. The `.*` in a search pattern was taken for the name of a hidden file such as `.env`, and a list of files to leave out for a reading of it. It no longer counts in the pattern of `grep` and its like, in a plain replacement of `sed`, and in Python or Node code that starts no program and lists no files. Everywhere else, and with a letter of such a name in it, a pattern counts as before.
