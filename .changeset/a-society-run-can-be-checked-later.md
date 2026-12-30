---
"@omega/cli": minor
---

Added: `omega society run --json` says for each member what it answered, on which model, for how many tokens, and which tools it had and called. Every run is also kept in `society-runs.sqlite` in Omega's home, with keys masked, and `omega runs get` shows it again.
