---
"@omega/cli": patch
---

Fixed: `auth.allowedProviders` in the managed settings now also holds where `AGENTCC_API_KEY` answers although a key of the provider is set. That is so for a few providers, such as DigitalOcean with `DIGITALOCEAN_API_KEY` in `omega chat --model digitalocean/<model>` and `omega gaia run`: the request goes to Future AGI. A list that names only the provider permitted it before. Now the list has to name `future-agi` or `gateway` for it, and the refusal says which key would answer and that `omega chat --backend <provider>` uses the other one.
