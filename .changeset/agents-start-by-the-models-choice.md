---
"@omega/cli": patch
---

Changed: at a terminal and in the chat gateway, no word in a message starts agents any more; the model decides. A question such as "can you run 2,000 agents?" is answered in words, where it started a task tree and a background researcher, or asked to. An order such as "use the society to compare these five libraries" works by the model's own call. To be sure of agents at a terminal, use `/task-tree run <task>` or `/route organism|society|elastic`. Piped input, `--json`, `-p` and `OMEGA_CHAT_ORGANISM_AUTO=1` work as before.
