---
"@omega/core": patch
"@omega/cli": patch
---

Changed: nobody is asked any more about a web address that `web_fetch` refuses by itself, such as `http://localhost:3000` or an address in your own network. The model gets the refusal at once. For a range of your own network it names the setting that opens it, `chat.webFetch.allowCidrs`.
