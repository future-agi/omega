---
"@omega/core": patch
---

Security: the check of a command for protected files follows the arguments of a program that is started without a shell more closely, and answers them as it answers the same words in a shell line. A program that is given the path of a protected file, or a text with that path in quotes, may be refused or asked about where it ran before, also one that only takes the path apart, such as `dirname`. So is a program that is given a key or a file with a sign-in in a protected folder: `ssh-keygen`, `ssh-copy-id`, `ansible`, `kubectl`, `npm`, `gpg` and `curl`. Commands on other files run as before.

Upgrade: recommended; there is nothing to change.
