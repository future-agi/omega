---
"@omega/cli": patch
---

Fixed: where `omega init` refuses `--model gpt-4o-mini` or `--model openai/gpt-4o-mini`, the message now begins with the spelling it reads: `Did you mean --model openai:gpt-4o-mini?`. A model whose provider is not clear gets the message it had.
