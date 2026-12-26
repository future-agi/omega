---
"@omega/cli": patch
---

Fixed: when a provider does not answer, the chat's question and its sentence name who gets your message. "Your server" is only a server that `omega chat` sends the message to: a proxy in `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`, your own Ollama, your company's GitHub. OpenRouter, GitLab, Azure OpenAI and Snowflake are named by their own names.
