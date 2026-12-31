---
"@omega/cli": patch
---

Changed: in a folder that is not trusted, a one-shot `omega chat "<message>"` answers without asking the model to run the project's tests, and stderr says so when files changed. A check that the launch asks for by name (`--verify-gate on`, `--contract-verifier on`, `--verify-tree deep`) is refused there before the model is asked, with exit 1. Trust the folder with `omega permissions trust-directory trusted`.
