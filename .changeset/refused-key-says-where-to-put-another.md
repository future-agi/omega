---
"@omega/cli": patch
---

Fixed: when a provider refuses a key that Omega reads from a variable or from a `<provider>.key` file, and nothing else is connected, the chat no longer asks a question whose only answer is "Not now". It says what to do, such as "Put another key in GEMINI_API_KEY and start Omega again.", and your message is back in the input. For a key file it no longer offers to enter another key, which would not have been used.
