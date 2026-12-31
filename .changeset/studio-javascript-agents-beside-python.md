---
"@omega/studio": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: a project with Python agents and JavaScript ones showed only the Python ones, and nothing said so. JavaScript agents that `package.json` names (`"omega": { "agents": [...] }`) open beside them now. For the others `omega dev` and `omega serve` say in the terminal which file looks like an agent and what to write there. To look for an agent in a JavaScript file is to run it, so beside Python agents none is started that you did not name.
