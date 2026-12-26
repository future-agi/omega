---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: when a background task ends, the open chat now says so in the conversation, and your next message takes the result to the model. Before, only a status row of the full-screen chat showed it for a few seconds. By itself, the model got the answer of a finished task only as one of its recalled memories, and nothing when the task failed or with `--lean`; otherwise it had to look the task up. The line names the task, says whether it is done or failed, and gives the `/task` command, and `/merge-task` when the task has its own checkout. The message carries up to 2,000 characters of a result; recalled memory can still hold more of a finished task's answer, as before. A result goes again when the message that carried it was not answered. A server that may refuse two user messages in a row, such as Gemma in LM Studio, gets the result and your message as one.

Upgrade: nothing to do. No model call starts by itself, as before; in the full-screen chat `/schedule on-event background:done <prompt>` starts one. A message sent after a background task ends now holds that task's result, so it uses a little more input. A question on the command line, `-p`, `--json` and piped input keep their output and what they send to the model.
