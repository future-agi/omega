---
"@omega/cli": patch
---

Fixed: when a team that sizes itself reaches its time limit, the model request of a member that is still waiting now always ends. Before, also in 1.9.0, the request could run on after the team had stopped, and its tokens were still paid for.
