---
"@omega/cli": patch
---

Changed: an allowlist rule such as `openai:*` in the admin's model policy no longer permits a model of another provider whose ID is typed with that name and a colon in front (`--backend openrouter --model openai:gpt-4o-mini`). A rule that is the whole ID, such as `mistral:7b`, still permits it on a local server and at an endpoint of your own.

Upgrade: an allowlist rule with a star after a vendor's name and a colon (`mistral:*`) no longer permits tags such as `mistral:7b` at an endpoint of your own. Write the whole tag (`mistral:7b`) or name your provider (`corp:mistral:*`). At another vendor or a gateway, the rule `openai:gpt-5` no longer permits a model typed `openai:gpt-5` either: put the provider in front (`openrouter:openai:gpt-5`).
