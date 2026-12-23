---
"@omega/cli": patch
---

Fixed: `omega login gitlab --api-key`, `omega setup` and `/login gitlab` in the chat save a valid GitLab token. Before, `omega login` and `omega setup` tested the token at an address that takes only tokens exchanged at gitlab.com first, which refuses a personal token, and stored nothing. Omega no longer tests a GitLab token when you save it, and `omega doctor --online` leaves it out: a wrong token is saved too, and the first message shows that it is wrong.
