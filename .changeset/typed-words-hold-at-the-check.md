---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when you say "stop after this" while Omega works, its last check no longer sends it on.

Before the last answer, a second look compares the work with what you asked for. It knew only your first message, so after "stop after file 2" or "leave the tests alone" it could call the rest missing, and Omega went on with it. Now it knows what you typed since, and the newest message counts. If you ask for something more while Omega works, it looks for that as well. A question such as "which file are you at?" changes nothing: the work goes on to its end. When Omega starts a stuck task afresh, it keeps those messages too. The same holds for the words with which you answer a question about a command, and for a message sent to a helper, to a run of `omega serve` or to an agent of your own while it works.
