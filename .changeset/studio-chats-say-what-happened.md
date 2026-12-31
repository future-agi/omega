---
"@omega/cli": patch
---

Fixed: chats in Omega Studio.

- When the saved agent of a chat was deleted meanwhile, Send says so by its name ("Weekend desk was deleted. ..."), the list of agents is read again, and the next press goes with the agent that is shown.
- A chat goes by its first message in the list, in its head and on Home. Before, the list said "Chat 3" where Home said the question. A name that you gave stays.
- A search or a filter that finds no chat says so in Chat too, with the way to clear it.
- Copy of a chat that waits for you says that it cannot be copied yet. It spoke of deleting, and the same words then stood in the delete window of another chat.
- After "Copy link to this chat" the first click on a chat below opens it.
- An answer has "Copy answer" in Chat, as in Graph.
- The State filter takes a dot path ("state.topic", "input.question"), so it finds the chats of an Omega workflow.
- A first message from Graph that the server refuses leaves no empty chat in the list.
- For an agent whose input is a plain text, Graph no longer says that a run does not see the earlier messages. It does see them.
- A file that is no picture is refused when it is chosen. Before, it was sent, and every later message of that chat failed.
