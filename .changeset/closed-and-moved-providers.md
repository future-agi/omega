---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: naming a provider whose service has closed or moved now says so, instead of an unknown name or a failed request. Clarifai, CrofAI, iFlow, Lilac and LLM Tech have closed. Inference.net has moved to `https://api.inference.net/v1`, and OpenCode Go to `https://opencode.ai/inference/go/openai/v1`: `omega chat`, `omega run --backend`, `omega login`, `omega setup`, `omega provider add` and `omega models` print the command that adds the new address. `omega run --backend opencode-go --model <model>` still uses the old OpenCode Go address, as before. A provider you saved under one of these names with an address of your own works as before.

Upgrade: `createProviderFromModel` in `@omega/core` now throws for `clarifai:`, `crof:`, `iflowcn:`, `lilac:` and `llmtech:`, where every request already failed; use a model of another vendor. It also throws for `inference:`, whose old address answers 404 to every request: pass a provider for `https://api.inference.net/v1` with your key. `opencode-go:` is unchanged.
