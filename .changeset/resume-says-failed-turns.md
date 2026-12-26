---
"@omega/cli": patch
---

Fixed: when a session is resumed, a turn that failed or was never answered is no longer counted as a restored turn. Chat now says, for example, `1 turn restored, 1 failed; the last turn failed: couldn't reach the AI provider` or `1 turn restored, 1 unanswered`, in the full-screen and the line-mode chat and after `/resume`. The reason is the classified one the chat shows, never the provider's own error text. With `--json`, `restoredTurns` still counts every turn, and the new fields `failedTurns`, `unansweredTurns` and `lastFailure` are there when a turn has no answer.
