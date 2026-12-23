---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a tool written at run time never runs twice for one call. In a sandbox, a JavaScript tool that ended with exit code 9 and the words Node uses for an option it does not know was started a second time, so whatever it had done before that end was done twice.
Fixed: where Omega runs on Node 24 or later, such a tool now starts once. Node 24 and later do not know one of the options these tools start with. Before, the first start in a sandbox was refused by Node, before any code of the tool ran, and the tool then started again with another option; a tool shared in a team did so at every call. Now Omega asks the sandbox's Node once, before the first tool.
