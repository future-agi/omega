---
"@omega/agent-server": minor
"@omega/cli": minor
"@omega/sdk": patch
"@omega/core": patch
---

Added: `omega serve` takes a second access token, for the calls of the platform that runs it. A platform that deploys a customer's agent holds only the digest of the customer's token, so its own calls (a cron, a Test button) got 401. Put the `sha256:` digest of a token of the platform's own in `OMEGA_SERVE_PLATFORM_TOKEN_DIGEST` and both tokens work. The platform's caller is `{ kind: "service" }`, so access rules and receipts tell it from the customer, and it reaches no more than the customer's token does. With a project's own sign-in the project's rules still decide: the token admits nobody by itself. The server does not start when the value is empty, malformed or equal to another digest it holds. Once it has accepted the token in `Authorization` or `x-api-key`, it removes that header before the project's code reads the request, and the worker that runs the project's agents does not inherit the variable. JavaScript the server loads itself, such as a sign-in module or a custom route, can read the digest in its environment; a digest admits nobody. `omega deploy rotate-token --local-docker` keeps the variable, and `omega serve --help` names it.

Upgrade: nothing to change. Without the variable `omega serve` accepts the tokens it accepted before. The name is now reserved, as `OMEGA_SERVE_TOKEN` is: a deploy, `@omega/sdk` and the Python client refuse it as a setting or a secret, and `@omega/core` leaves it out of the environment of the commands it starts.
