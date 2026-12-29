---
"@omega/core": patch
---

Fixed: 549 of the 2,235 tools in the connector catalog can be called again. A catalog tool without a required argument, which is most of the "list" tools, stopped every call with `tool.inputSchema.required is not iterable`, in a dry run as well as for real. Such a tool now has an empty `required` list, and a call without arguments goes through.

Upgrade: nothing to change.
