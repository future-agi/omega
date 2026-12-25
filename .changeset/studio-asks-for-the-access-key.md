---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: When a project behind `omega serve` has its own sign-in and refuses a key, Omega Studio says so and asks for your access key. It had asked again for the server's token, which opens nothing there, without a word about the refusal. The first card asks for the access key too, the page no longer names the server's token file there, and `omega serve` no longer prints a link that "opens signed in" for such a project.
