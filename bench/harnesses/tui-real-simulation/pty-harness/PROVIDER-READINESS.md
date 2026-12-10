# Provider Readiness Diagnostics

`provider-doctor.mjs` separates local credential readiness from live provider proof. For Codex and
OpenAI, it invokes `omega connect status --json` and consumes only the redacted setup receipt. A
stored OAuth session is reported as `credential-ready-no-model-proof`; this confirms that Omega
Connect can see an OAuth credential without printing token contents, contacting a provider, or
making a model call.

The diagnostic remains `blocked` until a separate live preflight succeeds. OAuth readiness alone is
not evidence that a provider will accept the credential, that a model is reachable, or that the
agent performs benchmark tasks correctly.
