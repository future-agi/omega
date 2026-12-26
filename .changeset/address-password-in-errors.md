---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a model address holds a name and password (`https://name:password@host/v1`), the error of a failed model call no longer shows them. Node refuses such an address and quotes it whole, so the password reached `error` in `omega chat --json`, the result of `omega society run --json`, the error of `omega run`, `fusionError`, the trace and, for an address that does not parse, the saved session. The address now reads `https://[redacted]@host/v1` in all of them. The same holds for the embedders, the OpenAI-compatible speech provider and the `vertex:` transport, and for a `fetch` you pass to one of them yourself: your function is called as before, and the error Omega reports is a copy without the name and password. Every other error keeps its words, `fetch failed` included.

Upgrade: nothing to change in your code. Files written by an earlier version are not rewritten: if a provider address you use holds a password and you shared a saved session, a trajectory file or a trace, change that password.
