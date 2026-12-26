---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: `/continue` goes on where you pressed Esc, and no longer begins the work again.

After Esc in the middle of a long message, Omega knew which files it had read but not what was in them, so it read them all
once more, and you paid for them twice. The next request now holds each finished step with its result. The same holds for
"go on", for a message that ended with an error, and for a chat that you open again: `/continue` works there too.
In the chat without the full screen (`--no-tui`), `/continue` opens the list of saved chats as before: write "go on" there.
A step that was cut off is marked as such, so that Omega looks what it did before it runs it again.
When a provider finds the request too long for its model, the next `/continue` takes fewer of the steps along.
A chat that you open again shows one line, such as "You stopped here after 59 steps", in place of a long list of tool calls. Studio shows a saved chat in the same way.
