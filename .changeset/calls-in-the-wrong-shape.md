---
"@omega/core": patch
---

Changed: `app.run` says what is wrong when an option, an agent id or the messages are in the wrong place. An option object without any run option, such as `app.run(question, { maxTurns: 2 })`, was read as the input and the question as an agent id, so the error was `Unknown agent:` with the question in it. It now names the option and where it goes. An agent called by its name gets its id back, and a list of chat messages gets a pointer to `history`.

Upgrade: these calls of `@omega/core` failed before, too; only the text of the error is new, and `Unknown agent: <id>` stays for an id that matches nothing. A program that compares the text of the other errors needs the new one.
