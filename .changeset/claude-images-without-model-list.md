---
"@omega/cli": patch
---

Fixed: a picture attached in a chat on Claude or GPT-4o was dropped with "the current model can't see images" while Omega had no model list yet: on the first start, offline, or behind a firewall. Every Claude model since Claude 3, every Gemini model and OpenAI's GPT-4o, GPT-4.1 and GPT-5 chat models take images, so the picture is now sent.
