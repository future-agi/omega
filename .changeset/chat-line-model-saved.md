---
"@omega/cli": minor
---
Changed: in line mode, `/model <name>` typed at a terminal now keeps the model for the project, as the full-screen terminal does, and says `(saved for this project)`. The next `omega chat` in that folder starts on it. In piped input, in a script and in a prompt argument, `/model` still counts for that run only and writes nothing.

In a Bedrock chat in line mode, `/model` refuses a word that is no Bedrock model id or ARN, such as a typing mistake. `/model bedrock:<name>` still takes any name.

Upgrade: a `/model` switch you type in line mode at a terminal now changes `.omega/chat.config.json`. Start the chat with `--model <id>` to choose the model of one run only. Scripts that pipe their input need no change.
