---
"@omega/cli": patch
---

Changed: when a second look sends Omega back to work and its last answer is word for word the one that stands above, the chat and the `omega web` page say "Omega stays with this answer." instead of printing it again. An answer that differs in a single number is printed whole. The saved chat, `/copy`, `-p` and `--json` keep the full answer.
