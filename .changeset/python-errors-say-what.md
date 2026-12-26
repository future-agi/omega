---
"@omega/cli": patch
---

Fixed: when a run of a Python LangGraph project fails, the error shows what it is about. Omega replaced every text of four or more characters that was sent with the run, and every value of the environment, with "[REDACTED]", so an error read "no policy found for claim [REDACTED]". Only secrets are hidden now: a value whose field or variable has a secret's name, such as `api_key`, `token`, `password` or `authorization`, one that looks like a generated key, also inside an address or a sentence, and the password in an address. With `--content-lane=off` nothing that was sent comes back in an error, as before. In the errors of all Python projects, values such as those in `MISTRAL_API_KEY=...` and `--password ...` are hidden, and placeholders and types stay as they are.
