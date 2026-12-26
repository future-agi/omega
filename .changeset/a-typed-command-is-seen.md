---
"@omega/cli": patch
---

Changed: what you run in the chat with `!` was shown to you only, so `! npm test` and then "why does it fail?" did not work, and nothing said so. The line and what it printed now go to the model with your next message, and Omega says "Omega sees this output with your next message." under it. Of a long output the beginning and the end go along (8,000 characters), keys in it are masked, and it goes once: when that message fails, it goes with the one after. What a command prints that names a file with keys or passwords, such as `! cat .env`, stays with you, and Omega says so. A chat that ran on a model of your own computer keeps it there, like the rest of the chat. Scripts and `--json` are not changed.
