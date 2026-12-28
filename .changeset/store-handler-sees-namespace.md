---
"@omega/cli": patch
"@omega/agent-server": patch
---

Fixed: a LangGraph auth handler for the Store (`@auth.on.store`, or one of its actions) can allow an operation under `omega serve`. It sees `value["namespace"]` and, for one item, `value["key"]`, and a failed `assert` in it answers 403. Before, every operation that such a handler allowed answered 500. An operation that only an any-resource or global handler allows stays refused, because that handler has not said that it looks at namespaces.
