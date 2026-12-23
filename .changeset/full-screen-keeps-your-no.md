---
"@omega/cli": patch
---

Fixed: in the full screen, a key variable you said no to is not used when another provider takes over from one that is down, and `/model` shows its provider as not connected and asks for a key. A chat you start with `--backend` for that provider still uses the variable.
