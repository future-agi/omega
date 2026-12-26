---
"@omega/memory": patch
"@omega/cli": patch
---

Changed: a token that stands alone in an address (`https://TOKEN@host/…`, as `git remote -v` and a git configuration show it) and the value of a sign-in header (`Authorization: Basic …`, `Bearer …`, `token …`, also as git's `extraheader`) are masked like other secrets, and no memory is stored with them. Names before a host, such as `https://alice@bitbucket.org/…`, and examples in a guide stay readable.
