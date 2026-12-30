---
"@omega/cli": minor
---

Added: the page of `omega web` asks before a command, a file or a tool that needs your yes. It shows the whole call and why it asks, with Allow and Deny, and the turn waits. What the sandbox refuses is refused without a question. Only the login that started the turn sees and answers the question, and a newer login ends it with a no. A call too long to show whole, or with hidden characters, is refused, and so is every such call of a program that uses `/api/chat`: nobody can answer there.

Changed: with automatic folds on, a fold that failed or freed too little is tried again after one turn while the conversation stays over 90% of the context window; before, it was not tried again. `--model auto` begins on the sign-in you saved, and ranks your other keys once a turn moves away from it. `omega web` ends sessions that nobody uses when its memory runs low; one that is answering stays.
