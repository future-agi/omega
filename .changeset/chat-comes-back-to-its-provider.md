---
"@omega/cli": patch
---

Fixed: a full-screen chat that went to another provider comes back with `/model <id>` to the provider it was on, not to another one that has the same model. Before, a chat on a ChatGPT, Claude Code or GitHub Copilot sign-in came back on an OpenAI or Anthropic API key when one was set, and that key was billed. The same holds for an ID with a maker's name that the chat used before: `/model openai/gpt-4o` goes back to OpenRouter when the chat asked OpenRouter for `openai/gpt-4o`. GitHub Copilot also takes GPT, Claude, Gemini and Grok ids that Omega does not list for it; from Copilot itself these went to an API key too. In a chat that was on neither, an id that the OpenAI key and the ChatGPT sign-in both list goes to the key, as before. Omega remembers where a chat was only while it runs: in a chat opened again with `--continue` or `--resume`, name the provider to go back, `/model openai-chatgpt`, `/model github-copilot` or `/model openai`.

Upgrade: nothing to set. On GitHub Copilot, name the provider when an API key should answer: `/model openai/<id>` or `/model anthropic/<id>`.
