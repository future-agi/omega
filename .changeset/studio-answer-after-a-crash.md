---
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: when Omega Studio stopped in the moment of an Approve or Reject, every later answer to that question was refused with "already being resumed by another caller" or "retry shortly". The answer is taken now once the process that held the run is gone. The start page's advice for an agent without an `app` names the form that lets Studio ask about its tools.
