---
"@omega/cli": patch
---

Fixed: `omega chat --model <provider>/<model>` and `--model <provider>:<model>` now work for a provider you added with `omega providers add`, as `/model <provider>/<model>` does. The model goes to that provider, also when another backend is saved, one that no longer exists or one that has a model of the same name. With `--backend`, and in a saved backend and model, the model name is sent as it is written, so a model whose own id starts with the provider's name, such as `moonshotai/Kimi-K2` on a provider named `moonshotai`, stays whole. So does a name that provider lists in full.

Changed: `omega chat --model <id>` with no backend chosen or saved now goes to a provider you added when no other provider that is set up lists that id. One line says who answers and which key pays. When several list it, nothing is sent: the chat names the providers you added that list the model, and the exact `--backend` command to use. When you said no to the key of your own provider, that key does not pay for such a start: the chat stops and names the provider, the key's variable and the `--backend` command that uses it. In 1.9.0 every such start was refused.

Upgrade: when a provider you added has the same id as the first part of a model name, `--model` alone now means your provider. With a saved `openrouter`, `omega chat --model meta-llama/Llama-3.3-70B` goes to your provider `meta-llama`, and with a saved `ollama`, `--model gemma:7b` goes to your provider `gemma`. To keep the other one, name it: `omega chat --backend openrouter --model meta-llama/Llama-3.3-70B`. In a chat saved on a provider you added, `--model <its id>/<model>` alone sends `<model>`; to send the whole text as the model's name, put `--backend <its id>` beside it.
