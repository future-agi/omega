---
"@omega/studio": patch
"@omega/studio-protocol": patch
---

Fixed: the Schemas sheet and `GET /studio/v1/entries/{entryId}/schemas` show the `contextSchema` and the `configurable` fields that omega.studio.json declares for an agent or a workflow. The sheet said that the agent declares none. The LangGraph-compatible `GET /assistants/{assistant_id}/schemas` gives them as `context_schema` and `config_schema`.
