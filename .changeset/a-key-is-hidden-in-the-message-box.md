---
"@omega/cli": patch
---

Changed: a key that you paste or type into the message box of the full-screen chat is no longer shown there. As soon as Omega sees what it is, the box draws `sk-••••••` and says that it looks like a key; the same holds for the line you write on a card and for a message to a helper. The list of all steps (Ctrl+O) shows a key that was sent in its short form, like the chat. In the box only the drawing changes: the text stays in the box, and Enter asks what to do with the key as before. A key that is pasted while `omega` still starts is no longer written by the terminal either (Linux and macOS). A long value behind a name that says it is secret, such as `aws_secret_access_key=`, counts as a key there too: it is hidden, and Enter asks before it goes to the model.
