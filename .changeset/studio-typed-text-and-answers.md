---
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: in Omega Studio, text you typed on an agent's card on the start page is in the message box after you press Open or the agent's name; before, an agent that opens in Chat lost it. A form and an agent without a declared input take it along too. Text you have not sent also stays when you go back to the start page, forward again, or between Chat and Graph, for the conversation it was typed in, until the page is reloaded. And Chat shows an answer's headings, lists and bold words, as Graph does, instead of the characters `##`, `-` and `**`.

In both views each item of a numbered list keeps the number the model wrote, a command between two groups of three backticks on one line is shown instead of an empty box, and a very long line can no longer stop the page for seconds.
