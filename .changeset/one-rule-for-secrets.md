---
"@omega/core": minor
---

Changed: Omega hides secrets by the same rules everywhere it writes or sends text: in traces and spans, in trajectories, in telemetry about a crash and in the live steps of a managed run. A password in JSON that is held as text, a list under a name such as `apiKeys`, a value of several words, a pair such as `{"name":"token","value":"…"}` and a private key over several lines are now hidden in all of them. A count of tokens stays readable.

`@omega/core` exports the parts of these rules for your own output: `redactSecretsInJsonText`, `redactSecretsInTextAndJson`, `redactSecretListsInText`, `secretPairName`, `secretArgumentNames`, `isPairNameField`, `isReadableUnderSecret` and `isTokenCountFieldName`. `@omega/core/oss-telemetry` exports `redactTelemetrySecrets`.

Upgrade: nothing to do. JSON of more than the size Omega reads as a whole is now left out of a span as `[redacted oversized JSON]` instead of being cut in the middle. The type of `omegaRuntimeAdapterSchema` lists the same values in another order.
