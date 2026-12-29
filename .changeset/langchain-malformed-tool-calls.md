---
"@omega/langchain-adapter": minor
---

Fixed: `fromLangChainChatModel` no longer drops tool calls that LangChain reports in `invalid_tool_calls`. A call whose arguments LangChain could not parse is refused and the model is asked to send it again, as with Omega's own providers. Before, a reply with only such a call looked empty, and one next to valid calls was lost.
