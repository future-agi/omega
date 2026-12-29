---
"@omega/cli": minor
---

Added: the messages that `/compact` folds into a summary are saved with the chat. `/history`, `/export` and the search of saved chats show them after the chat was closed; the model still reads only the summary. `/delete`, `omega sessions rm` and `omega memory erase` take them with the chat, and look for their words in other local files and in forks.
