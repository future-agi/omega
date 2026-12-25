---
"@omega/cli": patch
---

Fixed: a sign-in that is cancelled, declined, too late or not offered in your country or region now says so in plain words, with the command to run next, in the terminal and in the chat. Before, Omega showed the provider's raw JSON, or called every refusal a region problem. Ctrl-C while Omega asks for a pasted code now says that the login was cancelled. The browser page no longer says "Omega is connected" before the sign-in has worked. A sign-in that ends without a token or without a pasted answer says too that nothing was stored. An address pasted in quotes or angle brackets is taken.
