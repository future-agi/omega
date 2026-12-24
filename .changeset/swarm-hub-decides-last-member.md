---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: the swarm hub now decides when a member that gets a rate limit or a gateway error fails, instead of each `omega worker --swarm` by itself. Such a last member could wait for the run's time limit when its worker had not finished any member, or when another worker had taken a member that this one gave back. And a member could fail during an outage because a call that began before it was still answered. Update the hub (`omega serve`) before its workers: an older hub gives such a member back until the run's time limit.
