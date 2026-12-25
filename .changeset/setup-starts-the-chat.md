---
"@omega/cli": patch
---

Fixed: when `omega chat` does not start on the provider or model you asked for, the start screen offers exactly that: the provider you named, such as OpenAI for `--model openai/gpt-4o`, or one that has the model and a key. When no provider here can run it, the screen says what is missing, and no longer offers another model as if it were the one you asked for. When the provider does not have the model, it says that quick setup starts with another one. A key you add with `/login` keeps the model you asked for.
