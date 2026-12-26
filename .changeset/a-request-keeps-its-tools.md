---
"@omega/cli": patch
---

Fixed: Omega runs your tests when you ask "check whether all tests in this repo pass". The full-screen chat took requests with words such as "check", "read" or "review" together with "all" or "repo" for a look around and took the shell and the edit tools away for that message, so Omega went round in circles for minutes and answered nothing. "Run the tests and tell me which failed" was taken for a question about its progress, and Omega was told to start nothing, also in a chat that a script feeds through a pipe. The words of a message take no tool away any more. Every command still asks as your permission level says, and `tool_search` offers only what Omega can really call.
