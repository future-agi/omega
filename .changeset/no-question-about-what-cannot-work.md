---
"@omega/cli": patch
---

Fixed: Omega asked about a line such as `npm start > /tmp/server.log &`, and after the yes it failed, because a command cannot write outside the open folder. Nobody is asked about such a line any more, also when it stands among others, and Omega learns at once where the output can go.
