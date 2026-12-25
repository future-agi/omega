---
"@omega/cli": patch
---

Changed: after you sign out of a provider with `/logout`, or in another window, a running chat no longer changes to that provider by itself when another one fails or when `--model auto` chooses. A sign-out of ChatGPT counts for an OpenAI API key too. The chat says that the provider is left out. `/model` still goes there, and a new sign-in in the chat brings the automatic change back.
