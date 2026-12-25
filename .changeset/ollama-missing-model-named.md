---
"@omega/cli": patch
---

Fixed: when Ollama does not have the model, the full-screen chat said only "Message failed." It now names the missing model and points at `/model`, which shows the models Ollama has or the one to download.
