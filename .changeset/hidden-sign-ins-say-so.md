---
"@omega/core": patch
---

Fixed: when git, ssh or the GitHub command line cannot sign in because command isolation hides your keys and saved sign-ins, the result says so and names two ways out. Until now it only showed ssh's own words, such as "Host key verification failed" or "Bad owner or permissions", which point at a set-up that is right.
