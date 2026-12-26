---
"@omega/cli": patch
---

Fixed: when a chat still runs on a key variable that you said no to, because the folder's settings or the command name its provider and no other key is saved for it, the first line says so: "Using OpenAI (gpt-6.2-sol) with the key in OPENAI_API_KEY." It also names the command that saves another key. Before, the chat used that key and said nothing.
