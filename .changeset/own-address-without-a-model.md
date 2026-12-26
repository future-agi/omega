---
"@omega/cli": patch
---

Fixed: a model server of your own that was saved without a model no longer leaves the chat unusable, for example when it was not running yet or gives no list. The model you name with `--model` is used. Without one, Omega asks the server again when the chat starts, for two seconds at most, and uses what it names. If it names none, the chat opens and asks which model the server has, and goes on by itself once the server answers. A chat saves the list in your `models.json`; `-p`, `--json`, a pipe and a CI run use it and change no file. "Look for new models" in `/model` asks your own servers too, so a model that a server gets later appears there. `omega providers add` now keeps the model that `--model` names.

Fixed: when a chat cannot start, the row under the message box no longer says "reading your settings" for as long as the chat is open. A start that takes longer than a few seconds says what it waits for, and one that ended says how to go on.
