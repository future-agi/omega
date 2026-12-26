---
"@omega/cli": patch
---

Fixed: a chat that you open again no longer lets you believe that a server still runs. "✓ stopped npm start" comes back where it stood, and one line below the chat says what ended when you left: "npm start is not running any more." Omega knows it too and does not repeat that it runs.
