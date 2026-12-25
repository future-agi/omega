---
"@omega/cli": patch
---

Changed: when `--model` names another maker's model and the chat therefore leaves your saved provider, one line on stderr says which provider answers, which key pays, by the name of its variable, and how to stay on the saved one. For example, with Groq saved and `OPENAI_API_KEY` set, `omega chat --model gpt-4o` goes to OpenAI and says so. A model that the saved provider serves itself stays there, and stdout stays as it was.

Upgrade: nothing to do. To keep the saved provider for a model ID of another maker, name it with `--backend`, as in `--backend groq --model gpt-4o`.
