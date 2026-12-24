---
"@omega/cli": patch
---

Fixed: When the ChatGPT sign-in with token sharing (`openai-chatgpt`) fails or runs out of time, the message now also names the other ChatGPT sign-in: "ChatGPT (OpenAI)" in the list, or `omega login openai --oauth`. The sign-in itself is unchanged.
