---
"@omega/cli": patch
---

Fixed: `omega chat --model openai/<model>` starts with a model that models.dev marks as deprecated, as `--backend openai --model <model>` does. It was refused with a hint to an option that the command line does not have.
