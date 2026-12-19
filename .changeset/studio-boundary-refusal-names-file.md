---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: `omega dev` now shows which module it refused to load. The refusal used to say only that "the module file is outside the admitted project root and the installed Omega runtime directory", without naming the file. The message is unchanged, and the terminal now lists the refused file, the admitted project root (or that none is admitted yet) and the installed Omega runtime directory under it. These paths travel in the refusal's details, never in its message, so crash telemetry still carries no local paths. What Studio admits is unchanged.
