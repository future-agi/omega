---
"@omega/core": patch
---

Changed: the end of a container workspace starts the container CLI only when a container can be there. A workspace that this process made itself, and in which nothing was ever started, is removed without it, so many short tasks at once end sooner. In every other case the containers are listed and removed as before: after a restart, after a start that failed, and for a workspace that was adopted, recovered or belongs to a pool.
