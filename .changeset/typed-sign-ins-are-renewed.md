---
"@omega/cli": patch
---

Fixed: `omega chat --model xai/<model>` and the same form for every other provider with a sign-in now renew a sign-in that has run out, as `--backend xai` does, and save the renewed one. Before, the chat ended with "401" some hours after `omega login`. `anthropic/<model>` with a Claude sign-in and `openai/codex/<model>` send the same request as `--backend` does, and `--model vertex/<model>` names the form that starts it: `--backend vertex --model <model>`.
