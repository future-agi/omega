---
"@omega/cli": patch
---

Security: `omega acp`, the editor server, now keeps to the company's model rules (`models.allowlist` and `models.denylist` in the managed settings file), as chat and the other commands do. It ignored them before, so an editor could use a model that the company forbids. The rules are read at each prompt, so a changed rule holds from the next one. A model that they refuse is sent nothing: the editor shows the refusal as the answer to the prompt. A settings file that cannot be read refuses every model.

When you named no model and the rules allow `gpt-4o-mini` but not the new default `gpt-6-luna`, the editor server goes on with `gpt-4o-mini` until OpenAI ends it on 14 January 2027, and says so in one line on stderr. When they allow neither, the refusal says to set `OMEGA_MODEL`.

Upgrade: if the editor server now refuses its model, name one that the rules allow, for example `OMEGA_MODEL=openai:gpt-5.5` or `OMEGA_MODEL=anthropic:claude-opus-5-6`, in the environment your editor starts `omega acp` with. Or ask your administrator to allow the model in the managed settings file.
