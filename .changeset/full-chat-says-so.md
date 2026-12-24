---
"@omega/cli": patch
---

Fixed: when a chat is longer than the model can read at once, the chat now says so and what to do: `/compact`, a shorter message, or `/new`. The plain chat used to say only "Details withheld". When the summary for a `/compact` you typed cannot be written, the chat tells you why and stays open; a piped chat used to end there.

Upgrade: nothing to do. A failed `/compact` in a piped chat is now a `refused` receipt with a reason, not a failed command.
