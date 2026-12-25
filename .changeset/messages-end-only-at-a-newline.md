---
"@omega/agent-harness": patch
"@omega/agent-server": patch
"@omega/cli": patch
"@omega/core": patch
---

Fixed: on newer Node versions (seen with Node 24), `omega mcp serve` and `serveMcpStdio` lost a call whose text held an invisible line separator (U+2028 or U+2029), as text pasted from a web page or a document can. The call got no answer, only two parse errors without an id. A message now ends only at a newline, with or without a carriage return before it, also when a character arrives in two parts and when the message is very long. The MCP servers and clients in the `omega hub new` templates and in the notes examples lost messages in the same way and are repaired too. If you copied one of them, copy it again or read its input as the new version does.

Omega also writes the two characters as `\u2028` and `\u2029` in the JSON lines it sends to other programs, so a program that reads them with `node:readline` gets whole messages: calls to an MCP server over standard streams, answers of `omega mcp serve` and `omega memory mcp`, messages to an ACP editor, input for lifecycle hooks, and the JSON output of `omega agents run` and of the code-worker REPL. The parsed values are the same as before.

Upgrade: nothing to change for a client that ends each message with a newline, as MCP asks. `serveMcpStdio` no longer takes a carriage return alone as the end of a message; a client that sent only that must send `\n` or `\r\n`.
