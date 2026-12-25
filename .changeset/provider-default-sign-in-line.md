---
"@omega/cli": patch
---

Fixed: `omega provider default openai <account>` with your ChatGPT sign-in as the account says on stderr when `omega chat --model openai/<model>` still uses an API key, names where that key is, and gives the command that uses the sign-in. Which key a chat uses, the exit status and the line on stdout are unchanged.
