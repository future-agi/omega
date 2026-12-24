---
"@omega/core": patch
---

Fixed: when the text of a provider's error cannot be shown safely, the error keeps its status, its wait and its class, so the call is still tried again where it was before; the text reads `[diagnostic withheld]`. The name of the spending limit in a refusal is masked as the message is.
