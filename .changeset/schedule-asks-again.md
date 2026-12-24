---
"@omega/cli": patch
---

Fixed: a one-time `/schedule` prompt is no longer lost when the full-screen chat is killed or closed while its first approval card is open. The next chat window of the project says so and asks again, and the prompt runs once, after your answer. A schedule that starts a saved workflow is not covered.
