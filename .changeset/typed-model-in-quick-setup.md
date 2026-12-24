---
"@omega/cli": patch
---

Fixed: `omega chat --model openai/gpt-4o` in a new home keeps gpt-4o when you choose "quick setup". Setup inside a chat, also `/getstarted use openai` in line mode, went on with the provider's default model whatever `--model`, the settings or `OMEGA_OPENAI_MODEL` named. `--model` needs the provider in the name, or `--backend openai` beside it: with `--model gpt-4o` alone, quick setup goes on with the default, as in 1.9.0. The model you name for one chat is not saved: later chats start on the default, or on the model in your settings.
