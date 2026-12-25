---
"@omega/cli": patch
---

Security: in a folder that is not trusted, a "session" or "always" answer no longer counts for the tool calls of `omega chat`, as for its command lines: it asks each time. The card of such a call offers only "once" and "deny", and says in one line that `/trust` changes that. The card of a file edit still offers to switch the chat to auto-edit. In a trusted folder nothing changes.

Upgrade: a script that relies on a saved answer for a tool, such as a tool of an MCP server, needs the folder to be trusted: run `omega permissions trust-directory trusted` in it once, at a terminal. Until then the call is refused, and the refusal names this command.
