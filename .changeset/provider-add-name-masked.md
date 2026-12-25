---
"@omega/cli": patch
---

Fixed: `/provider add` asks for the name of the variable that holds the key in a masked field, like the key itself. People often paste the key there, and it was drawn on the screen while the reply said that it was not shown; a short key such as `hf_...` was even taken as the name and saved. Text that looks like a key, that has a space inside it, or that is no variable name is now neither shown nor saved, and the reply says how to enter a key. A name is shown once it is accepted. The name of a variable that looks like a key itself, such as `PROXY20260101`, is accepted when that variable is set; the reply says so, and names `omega providers add --auth-env` as the other way. The answers `key`, Enter for no key, and `cancel` work as before.
