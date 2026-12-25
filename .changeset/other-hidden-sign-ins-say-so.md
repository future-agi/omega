---
"@omega/core": patch
---

Changed: when aws, npm, gcloud, kubectl, terraform, az, firebase, heroku, twine, cargo, psql, docker or gh cannot sign in because command isolation hides your saved sign-in, the result says which one is hidden and names two ways out. Until now it only showed the program's own words, such as "Unable to locate credentials" or a long error trace, as if you had never signed in.
