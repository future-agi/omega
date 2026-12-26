---
"@omega/core": minor
---

Added: `OMEGA_OTEL_EXCLUDE_KINDS`, a comma-separated list of event kinds that the OTLP exporter built from the environment (`resolveOtelEgressFromEnv`, and the default trace sink that uses it) never exports, and an `excludeKinds` option on `FutureAgiTraceSink`. Both add to `DEFAULT_OTEL_EXCLUDED_KINDS` rather than replacing it, so they can only keep more in the process: `model.stream.raw` keeps the one root-span event per provider stream frame out, and the token-level `model.stream.delta`, `.token` and `.chunk` events stay excluded whatever the value. The programmatic `OtelEgressOptions.excludeKinds` still replaces the list, and an `excludeKinds` passed to `resolveOtelEgressFromEnv` wins over the variable. Unset, blank, an absent option or `[]` leaves export exactly as before. The sink the runtime attaches from `FI_API_KEY` and `FI_SECRET_KEY` has no variable yet; pass `{ excludeKinds }` to `createFutureAgiTraceSinkFromEnv` to build one with it.

<!-- api-compatible: @omega/core#FutureAgiTraceSinkOptions - adds only the optional excludeKinds field, in a second declaration that merges with the first; every existing options object still compiles -->
