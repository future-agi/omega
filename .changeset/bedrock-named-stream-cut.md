---
"@omega/core": patch
---
Fixed: when the connection drops inside an answer from Amazon Bedrock, the call now fails with a `ModelStreamInterruptedError` with `transportCut: true`, as for the other providers, and `resendStreamCutAfterOutput` applies to it. In the full-screen chat a Bedrock answer that is cut after some text is therefore replaced by one new answer. Before, the plain socket error came through and the answer was not asked for again.

Upgrade: code that looks for the socket error of a Bedrock stream (`terminated`, `UND_ERR_SOCKET`) finds it in `error.cause`.
