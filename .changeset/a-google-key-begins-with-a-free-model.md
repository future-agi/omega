---
"@omega/cli": patch
---

Fixed: a Google key begins with `gemini-3.5-flash-lite` again, as before 1.14.2: in `omega setup`, in `omega login`, with a key from the environment and in the list that opens after a key in the chat. 1.14.2 took the newest model of the list that Google gives for the key, and that list also names models that a key of the free plan cannot use. You can choose any other model with `/model`. If you connected Google with 1.14.2 through `omega setup`, `omega login` or a key from the environment, the chat begins with `gemini-3.5-flash-lite` too.

Fixed: keys that begin with `AQ.`, as Google AI Studio makes them now, are known as Google's. The chat no longer asks which company they are from.

Upgrade: if you took the marked model in the list inside the chat with 1.14.2, it is saved as your choice. Type `/model gemini-3.5-flash-lite` once to change it.
