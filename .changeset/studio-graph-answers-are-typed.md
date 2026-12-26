---
"@omega/studio-ui": patch
---

Fixed: when a LangGraph graph asks a person, Studio's **Send answer** no longer sends `{}` that nobody typed. The answer box starts empty and asks for an answer. A name in **Update** that the graph's state does not have is said before anything is sent, with the names it has; it ended the whole run as Failed. With **Go to**, the card says that the graph's own next step runs too. **Answer all** takes plain text as well as JSON.
