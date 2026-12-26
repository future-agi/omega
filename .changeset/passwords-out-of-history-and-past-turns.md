---
"@omega/cli": patch
---

Security: a password that Omega knows from its own environment, such as `DB_PASSWORD`, stands as `[redacted]` in two more files of the Omega home, `chat-input-history.jsonl` and `trajectories/trajectories.jsonl`, and in what goes to a TrajectDB server. The lines that are there already are masked at the next start. A message that you bring back with Up in a later chat has `[redacted]` there too. A password that is one ordinary word, such as `postgres`, stays in both files, so that your old messages keep their meaning.
