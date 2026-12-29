---
"@omega/core": patch
---

Fixed: when a model calls a tool that is not there, the error names up to three tools with a similar name, such as `Unknown tool: read_file. Did you mean "file_read"?`. A call with a missing argument, or one the tool does not take, also gets the list of the fields the tool takes and the ones it needs. An agent with a list of its own tools still answers a call outside that list with the words it had before.

Upgrade: nothing to change. The errors start with the same words. A program that compares one whole should compare its beginning instead.
