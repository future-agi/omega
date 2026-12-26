---
"@omega/cli": patch
---

Changed: when a command only tests, checks or builds your project, the yes for the chat is the first line of the question: "Yes, npm test in this chat". "Only this time" stands last. The answer itself is the one you could choose before: the same script in the same folder, also with other plain options, until the chat ends. When the script or its settings change, Omega asks again, and tools that your settings or your company ask about are still asked about each time. "No" stays marked.

In the chat without the full screen, `y` gives that answer and `o` allows only this one run. Every other command is asked about as before.
