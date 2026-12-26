---
"@omega/cli": patch
---

Fixed: a long message in a language other than English no longer reaches the model with damaged characters in `omega web`. The server read each part of a request by itself, so a character whose bytes were in two parts became two or more replacement marks. This also applied to `POST /api/chat`, `/api/chat/stream` and `/api/eval` when a program calls them.
