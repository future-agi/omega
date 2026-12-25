---
"@omega/cli": patch
---

Changed: `--model <provider>/<model>` or `--model <provider>:<model>` alone now runs on a provider you added with `omega providers add` in `omega run`, `omega web`, `omega mcp serve` and `omega society run` too. `omega acp` reads `OMEGA_ACP_MODEL` and `OMEGA_MODEL` the same way when no backend or base URL is set beside them. In a line-mode chat, `/model <provider>/<model>` or `/model <provider>:<model>` for such a provider moves the chat there. On an address in `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`, which may serve a model of that name itself, the chat stays, the name is sent as typed, and a line names the command that starts a chat on your provider.

Upgrade: with a provider you added, `omega run --model <its id>/<model>` without `--backend` now sends the input to that provider instead of running the spec's own model. Leave `--model` out to run the spec's model. An editor that starts `omega acp` with `OMEGA_ACP_MODEL=<its id>/<model>` and no backend now reaches that provider instead of OpenAI; set `OMEGA_ACP_BACKEND=openai` to keep OpenAI. In a line-mode chat on another provider, such a name no longer changes the model: with a provider of your own called `gemma`, a chat on `ollama` answers `/model gemma:7b` with the command for `gemma`; for that model on Ollama start `omega chat --backend ollama --model gemma:7b`.
