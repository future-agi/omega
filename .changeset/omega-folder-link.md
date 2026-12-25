---
"@omega/cli": patch
---

Fixed: when a repository brings `.omega` as a link to a folder outside it, a chat in a folder you have not trusted no longer reads or saves chats and memory there. Omega says so and names both ways on: remove the link, or run `omega permissions trust-directory trusted`. A link you made yourself is followed, also in the place of a folder with files that git tracks.
