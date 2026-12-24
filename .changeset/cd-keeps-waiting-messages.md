---
"@omega/cli": patch
---

Fixed: a message that still waits for its turn when you move the chat with `/cd` is no longer dropped without a word. The full-screen chat puts it into the message box of the new chat, not sent, and says so. Text you had typed but not sent goes along too. The chat without a full screen shows what it did not send, also before a `/restart`.
