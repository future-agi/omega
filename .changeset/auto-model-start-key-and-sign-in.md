---
"@omega/cli": patch
---

Fixed: in the full-screen chat started with `omega chat --model auto`, a question is no longer billed to a saved API key only because the chat happened to start there, when Omega would otherwise give it to one of your saved sign-ins. Omega 1.11.0, which was not published, did this with a saved Google key and a saved GitHub Copilot sign-in, for a question that mentions a picture file such as `shot.png`: it goes to Copilot, as in 1.10.1. With the picture attached, the question stays on the Google key, because the chat has no Copilot model that takes pictures.

Upgrade: nothing to do. To choose the provider yourself, start with `omega chat --backend <provider> --model auto`.
