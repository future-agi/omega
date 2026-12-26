---
"@omega/cli": patch
---

Fixed: a Google key begins with `gemini-3.5-flash-lite` again, as before 1.14.2: in `omega setup`, in `omega login`, with a key from the environment and in the list that opens after a key in the chat. 1.14.2 took the newest model of the list that Google gives for the key, and that list also names models that a key of the free plan cannot use. You can choose any other model with `/model`. If you connected Google with 1.14.2 through `omega setup`, `omega login` or a key from the environment, the chat begins with `gemini-3.5-flash-lite` too.

Fixed: keys that begin with `AQ.`, as Google AI Studio makes them now, are known as Google's. The chat no longer asks which company they are from.

Upgrade: if you pasted a Google key in the chat of 1.14.2 and took the marked model, there is nothing to do. When your plan does not have that model, the chat goes on with `gemini-3.5-flash-lite` at your first message and says so. In a project that is in a git repository its settings stay as they are, because a team may share them: there each new chat says it again, until you choose a model with `/model`. A script does not change the model; its error names the one to use.
