---
"@omega/cli": patch
---

Fixed: when a provider answers that a model does not exist, or that your account may not use it, `omega chat` now names the model, the provider and the way out, in line mode, in the full screen and for a single message. Line mode only said "Turn failed. Details withheld." When the model was an earlier default of Omega, the message also names the present one. With a ChatGPT sign-in it names a model that the sign-in has. In scripts these words go to stderr; stdout and the `--json` record are unchanged.
