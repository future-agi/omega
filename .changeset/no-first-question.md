---
"@omega/cli": patch
---

Changed: the chat never asks "how do you want to start?" any more, with "quick setup" and "complete setup". A chat with nothing connected opens the ways to connect a model, and Esc there gives the message box. The setup tour (`/getstarted`, `--onboarding`) begins at its first step, and its sign-in and model steps have the line "Skip this step".

Changed: a message sent before a model was connected goes out when a model has been chosen from the list, to that model. A key that begins like one of another company than the one it was asked for is not taken without a question. A login of Codex, Claude Code or GitHub Copilot that is finished in another window adds its line to the open list of ways to connect.
