---
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/studio-ui": minor
"@omega/agent-server": minor
"@omega/cli": minor
---

Added: the board of a swarm whose members run on other machines. `omega swarm watch --swarm <hub-url> --swarm-id <id>` opens Society Watch on the hub's board stream, and its keys control the swarm when `OMEGA_SERVER_API_KEY` holds the hub's serve token. `omega dev` shows the board on the Society screen when `OMEGA_SWARM_HUB_URL` names the swarm (`https://hub/swarm/v1/swarms/<id>`) and `OMEGA_SWARM_TOKEN` holds its token; the page gets neither. Both go on from the last event after a dropped connection and take the hub's snapshot when they fell behind, through the new `followSwarmBoard` of `@omega/studio-protocol`. The boards now name the worker pool that runs each member.

Upgrade: `SocietyBoardMember` has a new field `pool`, null for a member that no pool runs. Code that builds such a value adds it; code that reads one needs no change.
