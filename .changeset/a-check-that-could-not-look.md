---
"@omega/cli": patch
---

Changed: when the second look at finished work cannot run because its model call failed, Omega asks once more in the form of the chat's own requests, which have just worked. If that fails too, the answer comes with "Not verified" and the turn ends there. Before, the agent was sent back without a finding, and a separate critic went over the work again with requests and approvals of its own. A model that is at its limit is not asked again.
