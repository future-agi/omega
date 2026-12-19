---
"@omega/cli": patch
---

Fixed: in Studio, previewing or starting a state-edited fork of a LangGraph (bridge) entry no longer advertises or stores saved breakpoints that `updateAndContinue` does not execute. Plain replay bridge forks keep their saved breakpoints in both preview and execution, and unknown breakpoint node names are still validated and refused with `422`.
