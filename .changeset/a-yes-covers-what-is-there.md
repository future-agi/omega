---
"@omega/cli": patch
---

Changed: a yes to a folder covers the hooks that are there at that moment. Omega asks about a hook that is new or has changed, at the next start or at once in an open chat, and `/trust` answers it. Until then the hook stays out. When a hook that ran before each step is changed or gone, every step asks until you answer, at every permission level. In a script, `--trust-directory trusted` covers what is there for that run. In a folder that you trusted before this version, the hooks that are there now count as known.
