---
"@omega/cli": patch
---

Fixed: `omega chat` no longer refuses a model that your own server offers because the vendor's list does not have it. This applies when `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` points to your own server, such as LiteLLM, vLLM or a proxy, and to the LM Studio backend. Before, such a model worked until Omega had saved a list of the vendor's models; after that the chat ended with `model "my-model" is not available on openai` and sent nothing. At the vendor's own address a wrong name is refused as before.
