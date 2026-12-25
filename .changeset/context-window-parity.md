---
"@omega/cli": patch
---

Fixed: a context window set in `models.json` now counts however the chat starts. With `--model openai/gpt-4o` or `--model auto` the chat measured against the built-in window instead, and `/model` and `/context` in line mode never showed the one you set. The same holds for a provider of your own from `providers.json`. `/model` in line mode and `/context` now say `models.json` when the window comes from there, and full-screen `/context` shows the window and its source too. For a model Omega does not know, `/model` and `/context` in line mode said 180,000 tokens; they now say what the context meter uses, the window of the model's family or 128,000. When setup in the full screen ends, the meter shows the window of the model you picked at once.
