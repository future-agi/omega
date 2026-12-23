---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when Claude Opus 5.6 or Sonnet 5.6 reports that its reply did not keep to the format it was asked for (`schema_enforcement_failed`), Omega no longer uses that reply. No tool in it runs, and it is not taken as an answer or as JSON. Omega sends the request once more, as one of the retries that `--max-retries` allows, and says so in one line when the second reply fails too. In a message batch, such a result is reported as errored.
