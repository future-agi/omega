---
"@omega/cli": patch
---

Added: `omega chat --output-schema` now also checks `uniqueItems`, `contains`, `prefixItems`, `propertyNames`, `patternProperties`, `dependentRequired`, `dependentSchemas`, `if`/`then`/`else` and the common `format` values (`date-time`, `date`, `time`, `email`, `uri`, `uuid`, `ipv4`, `ipv6`, `hostname`), and reports what does not fit. The answer is printed with exit code 0 as before, and one line on stderr names the keyword and the place in the answer. What was already checked still ends with exit code 2.

Added: when a schema has a constraint Omega cannot check, such as `unevaluatedProperties`, a remote `$ref`, a pattern that does not compile or a misspelled type, one line on stderr names the keyword, where it is and, for an unsupported keyword, what to use instead. The chat goes on and checks the rest of the schema, as before.
