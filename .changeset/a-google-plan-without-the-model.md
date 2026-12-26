---
"@omega/cli": patch
---

Fixed: when your Google plan does not have a model (Google answers `limit: 0`), the chat no longer tries again until the time that Google names, because the answer is the same then. A model from your settings goes on with `gemini-3.5-flash-lite`, which the free plan has: the message is sent once more, one line says so, and the other model leaves your settings. The settings of a project in a git repository stay as they are, because a team may share them: there the change is for this chat. `/cost` counts the answer at the price of the model that gave it. A model that you typed is not changed, also when your settings name the same one: the list of models opens with one that works marked, and your message is back in the box. A script gets the reason and the model to use, also as the `fix` of a `--json` record. Where the key has no free use at all, the chat says that and asks for another one. `/model` says at Google's models that need a paid plan that they do.

Fixed: when the day's limit of a Google key is used up, the chat names the time from which it works again.

Changed: when a new key begins with a model that costs at least twice what Omega's usual one at that company does, `omega setup`, `omega login` and the chat say it once, for example "Model: gpt-6.3-astra, the newest. gpt-6.2-sol costs about a quarter; /model changes it."
