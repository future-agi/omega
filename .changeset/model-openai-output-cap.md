---
"@omega/cli": patch
---

Fixed: `omega chat --model openai/<id> --max-output-tokens <n>` said the limit "is not used: the model service of this chat takes no output limit" and sent the request without it. OpenAI's own API takes an output limit, so the request now carries it, as with `--backend openai`. A ChatGPT account still gets none, because that service refuses one.
