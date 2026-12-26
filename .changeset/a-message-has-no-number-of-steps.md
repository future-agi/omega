---
"@omega/cli": patch
---

Fixed: a message in the full-screen chat no longer ends after 32 steps with "Paused after 32 steps, the limit for one go". It goes on until its answer, until Esc, or until a limit that you set. It stops by itself when it repeats the same steps without anything new, 32 in a row, and says so; waiting for a build or a server does not count. Omega does not notice yet when a model tries ever new steps that all find nothing: Esc stops them, and so does a limit that you set. The same holds for background tasks. The helpers of a team shared the 32 steps of the message; a helper now has no number of steps either, and stops after 12 repeated steps in a row. A chat in which the same command had come four times in a row on four occasions no longer ends with "Message failed". After 32 steps the running rows also say what the message has used. `/goal run` goes on until the goal is met or nothing new comes; it ended after 5 rounds, and after 50 at most.

Upgrade: for a limit on cost, start the chat with `--max-budget-usd` or `--token-budget`. For a number of steps, set `OMEGA_MAX_TOOL_CALLS_PER_TURN=32` for each message, and name `--max-iterations N` for `/goal run`. A number above 256 in that variable, or above 50 for `--max-iterations`, now holds as you wrote it. Scripts (`-p`, `--json`) had no such limit and are the same.
