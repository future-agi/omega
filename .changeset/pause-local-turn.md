---
"@omega/cli": minor
---

Added: `/pause` and `/resume` in the full-screen chat hold a running turn and let it go on. The model call or tool that runs at that moment finishes; after it the turn starts no model call, tool, team or background agent until `/resume`, so a paused turn costs nothing. A goal loop, queued messages and the automatic summary of a long conversation also wait for `/resume` when the turn ends first. Agents that already work in the background go on and are still charged, and the screen says how many. While a team of agents works on the turn, `/pause` is refused with the reason. A chat that is killed or left while a turn is paused keeps no more of that turn than of any unfinished one.
