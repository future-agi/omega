---
"@omega/cli": patch
---

Fixed: `/login <provider>` in a chat that has no model yet now starts using the provider as soon as its key is saved. Before, it said "Your project model is unchanged" and every message still went to the offline echo. A new key for the provider in use replaces a key that was saved before, also in the running chat; before, the chat went on with the old key and failed again. When the provider's key comes from the environment (for example `OPENAI_API_KEY`) or from a key file in `~/.omega`, that key is still used first: the chat now says so, saves the new key, and tells you to remove the variable or file and start omega again. A chat that uses another provider keeps it, as before.
