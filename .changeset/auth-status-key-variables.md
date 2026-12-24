---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: `omega auth status` finds a key that is set for Azure OpenAI, CLOVA Studio, DigitalOcean, GitLab, Poe or Snowflake Cortex in the environment. It said "not configured" or left the provider out, although `omega chat` used that key. With `--json` the five new providers come after the ones that were there. For CLOVA Studio `omega chat` and `omega run` now also take the key from `CLOVA_API_KEY`, the name this command showed, when `CLOVASTUDIO_API_KEY` is not set.
