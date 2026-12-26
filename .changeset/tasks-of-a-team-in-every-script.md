---
"@omega/core": patch
"@omega/agent-harness": patch
---

Fixed: a team starts for tasks that are written in Hindi, Arabic, Thai, Chinese, Russian or any other script. Omega compares the tasks of a team, so that no two agents do the same work, and it looked only at the letters a to z. Two different tasks in another script then counted as one, and the team was refused. Letters with marks, such as é, ü and ø, count too. A task that says the same as another one is still refused, in every script. `parts` of a team in `@omega/agent-harness` are compared in the same way.
