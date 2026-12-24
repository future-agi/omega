---
"@omega/cli": patch
---

Fixed: `omega provider check --live` follows the managed list of permitted providers (`auth.allowedProviders`), for a built-in provider and for one of your own. A provider that is not on the list ends with the policy's words and exit code 2, and nothing is sent. Before, only the model policy was asked.
