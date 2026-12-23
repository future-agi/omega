---
"@omega/core": patch
"@omega/cli": patch
"@omega/agent-server": patch
"@omega/bench": patch
"@omega/sandbox-hosted-provider": patch
---

Fixed: accented letters, Chinese or Japanese characters and emoji in the output of a program that Omega starts are whole when that output arrives in pieces. Before, such a character could turn into `�`. This covers machine provisioners, the live output of a Docker sandbox, Docker commands of a deployment, recorded hub runs, test commands that check a change, and the runners of `omega bench`.
