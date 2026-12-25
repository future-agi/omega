---
"@omega/cli": patch
"@omega/core": patch
---

Changed: in a chat with a person, a finished answer stays on the screen when the second model sends the work back. Before, that answer disappeared without a word, and the last answer could forget what was made and how to open it. Now you read the answer, one line below it that says what was found, and then the last answer, which says again what was made, where it is and how to open it. Omega remembers both, also when you stop it in between. `-p`, pipes, `--json`, `--lean` and benchmark runs are as before.
