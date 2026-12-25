---
"@omega/cli": patch
---

Fixed: quick setup no longer says "setup complete" for a chat that did not start, as with `omega chat --model claude-sonnet-5-5` and no provider named. It now starts the chat on the model you asked for, and stays open with the reason when that fails. The start screen offers the provider you named, such as OpenAI for `--model openai/gpt-4o`, or one that has the model and a key, and shows the model it starts. When no provider here can run it, the screen says what is missing. A key you add with `/login` keeps the model you asked for.
