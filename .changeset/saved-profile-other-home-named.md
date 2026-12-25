---
"@omega/cli": patch
---

Changed: when a profile that `omega profiles use` saved has no key for the provider of the chat, and the chat goes on with the key in `~/.omega`, the chat says so once and names `/login`, which saves a key for the profile. The card with the terms of a subscription sign-in names the home of the profile, where your answer is saved.

Fixed: with such a profile, the model list is asked for with the key that the chat uses, also when that key is in a `.key` file of the profile.
