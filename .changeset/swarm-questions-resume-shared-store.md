---
"@omega/core": minor
"@omega/agent-server": minor
"@omega/cli": minor
---

Added: a member that runs on a swarm worker can ask the other members of its society, and hand them a task. `omega worker --swarm` offers it `ask_member` and `delegate_to_member` when the society allows them, and the question goes through the hub (`POST /swarm/v1/relay`) to the planner, which has it answered.

`omega society run --swarm` goes on where a stopped run of the same swarm id ended: only its unfinished parts run. When its plan has changed the run is refused, and `--replan` takes the new plan: parts whose work changed run again. A model can word the plan of the same goal differently, which counts as a change. The state is under `.omega/societies` in the working directory until every part is done.

`omega serve --run-store-url` keeps the swarms on Postgres as well, so servers on one URL share them and one goes on when another is gone. `omega serve --swarm-approvers <id,...>` (`swarmApprovers` in `startAgentServer`) names signed-in users who may pause, stop and steer swarms and read their receipts, besides the holder of the serve token.

`createSwarmHubControl` also controls squads and the whole swarm, returns each control's receipt, and reads the receipts of a swarm. When the answer to a control is lost, it looks for the control's receipt before it reports the failure.

<!-- api-compatible: @omega/core#createSwarmHubControl - it returns a SocietyRemoteControl with more methods, so every caller of `control` works as before -->
<!-- api-compatible: @omega/core#swarmControlPath - its request also takes a squad control, so every request it took before is still taken -->
