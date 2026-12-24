---
"@omega/cli": minor
"@omega/core": patch
---

Changed: in an elastic society, small parts of a request share a member, by how much there is to read and write. Every member costs about 2,000 tokens before it does any work, and more in `omega chat`, so with a member for each, 60 small parts cost seven times as much as with 8 members. Up to 8 parts each has its own member (in `omega chat`, as many as the request looks worth, at most 8). Past that, every large part keeps its own, and there is no limit: 500 large parts have 500 members. To choose yourself, set `--max-agents <n>` or `--max-agents unlimited` (one member per part), or say it in the request ("use 20 agents", "one agent per file").

Fixed: an elastic member is sent only the tools its part can use. In `omega society run` a member whose part needs no file has no tools, and in `omega chat` the tools that report on Omega itself are sent only when the request is about it.

Added: before the first elastic member starts, `omega society run` and the full-screen chat say how many members work on how many parts and, when no budget is set, how to set one. The JSON report's `plan` has `parts`.

Fixed: a `delegate_to_society` call in `omega chat` ended after 5 minutes, whatever its size, and nothing could raise that. It now has at least 30 minutes, more when its plan needs it, or the time that `OMEGA_SOCIETY_MAX_WALL_CLOCK_MS` sets.

Fixed: an elastic team that nobody set a time limit for stopped after 2 minutes, with parts left when there were many. Its time now grows with its plan: 10 minutes to plan, then 2 minutes and 10 more for each group of members that starts after another; a part that failed is tried again for about 2 minutes. `omega society run` on `fixed` and `tree` has 30 minutes (it was 1 and 3). A limit you set (`--max-seconds`, or `OMEGA_SOCIETY_MAX_WALL_CLOCK_MS`, which now holds for elastic teams too) is kept to the second. `--max-seconds` takes any whole number up to 2147483, the longest a timer can wait (about 24 days); it was at most 3600.

Changed: four members of an elastic team work at once to begin with, and more, up to 32, while the provider refuses no call; when it refuses one for its rate or its load, half as many. `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` and `--max-concurrent-subtasks` set a number that is kept.

Fixed: when the first three members of an elastic team are refused for the key, the account or the model, the others are not tried: 200 parts with a wrong key made more than 600 calls. Status 403, which some gateways also send for the content of one request, counts only when its text speaks of the key, the account or the region; when every member gets it, each part was sent once and none is sent again.

Fixed: a pasted list or log of hundreds of lines told an elastic team's planner to expect as many parts. List lines now count up to 12 in that estimate; a number of agents you ask for is used as you say it.

Fixed: the answer of a `delegate_to_society` call with many members could be longer than the model's context, which ended the turn with none of it shown. A long one is now saved in the folder of long command outputs, and the model gets the beginning of every member's answer with the place where the rest is.

Fixed: a society cuts a long answer, goal or draft between whole characters when it hands it to another member or to the chat's model. A cut inside an emoji sent half a character, which some providers refuse.

Fixed: after `/society-config agents unlimited` or `/society-config depth unlimited` every message failed with `TUI-TURN-001`.

Fixed: in a society tree, a team that was grown to help another and finished nothing grows no helper of its own. With a deep limit and members that all failed, such teams went on planning until the time was over.

Upgrade: a run with more parts than members had before uses more tokens than it did, because no part is left out and large parts have members of their own. Two to eight parts that need files cost about twice the tokens they did, because their members can now read the files and could not before; `--max-agents` with a third of the number of parts brings the old cost back (8 parts: 13,708 tokens, 6,376 before, 5,702 with `--max-agents 3`). A script that sets `--token-budget` or `--cost-budget-usd` close to what a run used can now end with exit 3; raise the budget, or set `--max-agents`.
