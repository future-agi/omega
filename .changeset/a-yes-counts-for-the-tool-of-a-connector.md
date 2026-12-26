---
"@omega/cli": patch
---

Changed: a yes "until you close Omega" on the card of a connector's tool now counts for more than the very same call. After the yes to `search_issues` the next search runs without a question, and after the yes to `create_issue` the next issue in the same project does. For a tool that takes a query for a database the yes covers queries that only ask. A tool that sends, pays, deletes or publishes something asks each time, and its card offers only the yes for that one time. When the server changes the tool, Omega asks again.
