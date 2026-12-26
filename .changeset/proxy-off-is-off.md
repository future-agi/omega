---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: with `HTTPS_PROXY` or `HTTP_PROXY` set, `NODE_USE_ENV_PROXY=0` now keeps Omega's own requests off the proxy: model calls, web pages, and requests to a run server or a deployment. Omega used the proxy all the same, so a model server inside your network could not be reached. The warning that Node does not use the proxy is not printed then, because that is what you asked for.

Upgrade: if you have set it to `0` and your requests have to go through the proxy, take the variable away or set it to `1`. Any other value, and no value, work as before.
