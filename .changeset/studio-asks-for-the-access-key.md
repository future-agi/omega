---
"@omega/agent-server": patch
"@omega/cli": patch
"@omega/studio-ui": minor
---

Fixed: When a project behind `omega serve` has its own sign-in and refuses a key, Omega Studio says so and asks for your access key. It had asked again for the server's token, which opens nothing there, without a word about the refusal. The first card asks for the access key too, the page no longer names the server's token file there, and `omega serve` no longer prints a link that "opens signed in" for such a project.

Upgrade: `StudioUiServeTokenSource` has one more kind, `sign-in`, for a project with its own sign-in. Code that reads such a value and handles every kind one by one needs a case for it.
