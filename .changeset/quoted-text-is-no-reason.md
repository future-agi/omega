---
"@omega/cli": patch
---

Fixed: when a provider's error quotes the code the model wrote or the message you sent, as Groq does after a failed tool call, chat no longer takes words like "billing" or "401" in it for an empty account or a refused key.
