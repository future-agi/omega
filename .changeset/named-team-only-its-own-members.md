---
"@omega/core": patch
---

Fixed: when a member of a named team (`runNamedTeam`) fails, the team no longer puts a made-up replacement in its place. Before, that replacement was asked to join the finished parts and was then refused, so the parts were never joined. Only the team's own members are asked now.

Upgrade: nothing to change in your code. `@omega/core` runs a named team without survival selection, as `societyLearning: { survivalPressure: false }` does for a society you start yourself.
