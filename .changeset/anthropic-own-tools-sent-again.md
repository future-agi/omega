---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a request to Anthropic whose only tools run on your machine is sent again like any other. Anthropic has its own form for the shell, the file editor and the memory tool, and Omega took those for tools that run at Anthropic, which may act twice. So `omega chat -p`, piped input, `--json` and line mode sent a request that went silent once and gave up. The same goes for a stream cut before its answer began, and for a 502, 503 or 504, where a program allows those to be sent again. A request with Anthropic's web tools is still not.
