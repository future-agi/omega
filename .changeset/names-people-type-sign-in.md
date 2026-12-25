---
"@omega/cli": patch
---

Fixed: `omega login chatgpt` signs in with your ChatGPT account, as `omega login openai --oauth` does. It answered "Unsupported vendor". `omega login claude-max` and `claude-pro` sign in with the Claude account the same way, and other names people type find their provider: `snowflake`, `x.ai`, `z.ai`, `moonshotai`, `open-router`, `hugging-face`, `vertexai`, `gemini-cli`, `mistralai` and more, in `omega login`, `omega auth login` and `/login`. `omega login openai` still asks for an API key.
