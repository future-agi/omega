---
"@omega/cli": patch
---

Changed: in the full-screen chat, Omega checks a change once and not several times. A small repair that is finished and tested is no longer sent round again for more proof, so it takes fewer model calls and asks you less often. The one check is a second model that looks at the change and can send it back for repair. It now also looks at code that Omega changed after plain words, such as "that is wrong, it should return 5" or "why does the login fail? fix it", which nobody checked before. "undo that" gets no check: you want the state from before. When the call of that model failed, the chat says so. `--lean`, benchmark runs and the chat gateway keep their checks, and `OMEGA_CHAT_COMPLETION_AUDIT=always` brings all of them back.

When a message asked for work and the last test run failed, Omega now says so itself under the answer: "The last test run failed: npm test". With `-p` the line goes to stderr, and `--json` has it as `lastTestRunFailed`.
