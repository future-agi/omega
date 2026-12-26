---
"@omega/cli": patch
---

Fixed: a Google key that was made a moment ago is no longer called wrong at once. Google can need up to a minute until a new key works and answers as if it were wrong until then. The chat, `omega setup`, `omega login` and `omega providers` try again for a minute when somebody is at the terminal, and say so. Esc in the chat, or Ctrl+C in a command, stops that at once. After that they say both: that Google does not accept the key, and what to do if it is new. A script gets the answer at once, as before.

Fixed: where Google does not offer its models, the chat says "Google does not offer this where you are." and leads to another service. Before, it said to choose another model, and none of Google's works there.
