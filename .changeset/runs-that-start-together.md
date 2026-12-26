---
"@omega/cli": patch
---

Fixed: when several runs of a Python LangGraph graph start at the same moment in a new project or deployment, none of them fails with `UNIQUE constraint failed: store_migrations.v` or `duplicate column name`. Each run sets up the store of the project when it opens it, and two of them could get in each other's way.
