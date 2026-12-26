---
"@omega/cli": patch
---

Fixed: in the full-screen chat a message, a background task, a helper of a team and `/goal run` went on for ever when the model tried ever new steps that all found nothing, such as the next line of a file or the next word to search for. After 50 such steps in a row Omega now asks the model what it looks for. A model that says so goes on. One that goes on without a word gets 16 steps more, and then it says what is done and what is missing. One step that finds something begins the count anew, waiting does not count, and commands and tools that do their work without a word never end a message. A model that writes a sentence beside each of its calls goes on as long as it does; Esc and a limit that you set stop it.
