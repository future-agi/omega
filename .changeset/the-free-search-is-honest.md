---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when the free web search gave no answer, a simple question of fact could end in several questions about addresses that Omega had guessed. The free search turns a computer away for some minutes when it asks too often, and in a data centre it often answers nothing. Omega now asks for web results one search after the other, a few at once and then with a short pause. After a no it does not ask for web results again for five minutes. The model is told not to guess addresses and to say what it could not look up. You read one sentence with what helps, once in a chat, and each such search says "no answer" in place of HTTP numbers. The pause is kept by each Omega on its own: two windows do not know of each other. A `web_search` result without an answer now has `reason`, and the HTTP numbers are in `detail`, no longer in `error`.
