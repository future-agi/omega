---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: after a turn of `omega chat` was stopped or failed, the model knows which steps of it are done. The history keeps a turn as its question and its text, so on "go on" the chat did finished steps again. Now a short note after the turn lists its finished steps and, apart from them, the calls that were started and may be done. In a request the note belongs to the assistant's answer, so user and assistant keep taking turns. It is saved with the session, is not shown as something you typed, and stays when `/compact`, `/checkpoint-fresh` or `/retry --replace` replaces the turn, or when a long next turn makes the runtime shorten the conversation.

Upgrade: nothing to change.
