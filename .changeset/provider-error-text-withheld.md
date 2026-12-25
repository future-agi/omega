---
"@omega/core": minor
---

Fixed: when the text of a model provider's error cannot be shown safely, the error keeps its status, its wait and its class, so the call is still tried again where it was before; the text reads `[diagnostic withheld]`. When a model's answer is not valid JSON, the error says where the answer stops being valid and names words such as `overloaded` in it, but no longer quotes it. `modelProviderHttpError` takes a new optional argument, `mask`: a function that goes over the reply first.
