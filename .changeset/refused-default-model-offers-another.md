---
"@omega/cli": patch
---

Fixed: when a provider answers that your account cannot use its default model, the chat no longer ends in a bare "Message failed.". It says so in one sentence, such as "Your NVIDIA key can't use nvidia/nemotron-3-ultra-550b-a55b.", and offers other models of the same provider, with one key to go on. None of them is known to cost more than the default, and where Omega does not know a price the choice says so. Your message is kept and sent once to the model you choose, and new chats with this provider start on it. The full screen asks this before it goes to another provider that is connected. Ollama names the download, and offers the models on your computer. A model you named yourself is never replaced, and a refused key or project is still called that. With `-p` or `--json` nothing is switched, and the error names a model to pass with `--model` where Omega knows one.
