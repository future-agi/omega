---
"@omega/core": patch
---

Fixed: the member that joins a named team's answers is now told who answered, who has no finished answer and who was not asked. It may give an answer only under the name of a member that really wrote it, and names the others as not asked or not answered.

Upgrade: nothing to change. The `objective` of an `integration` call is longer, and its `joinedArtifact` puts each member's name above its text, in the order of the plan.
