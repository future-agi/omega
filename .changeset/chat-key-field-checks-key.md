---
"@omega/cli": patch
---

Fixed: a key pasted into the chat now arrives, goes to the right provider and, where the provider can be asked, is checked before it is saved. A key copied with a space or a line end around it is accepted; before, the whole paste was dropped and the field stayed empty. A key whose first characters belong to one provider (for example Groq or OpenRouter) selects that provider, unless you already moved the selection; before, it was saved as an Anthropic key. When the provider refuses the key, the chat says so, saves nothing and asks for the key again; before, it said that setup was complete and every message failed. When the provider cannot be reached, the key is saved as before.
