---
"@omega/cli": patch
---

Fixed: `omega setup` asks again after an unknown vendor, a refused or empty key, a local server that is not running or a sign-in that failed, instead of ending with exit code 1 or 2 after one mistake. Leaving after a mistake keeps its exit code. It understands names as people write them (`OpenAI API key`, `ChatGPT`, `Google Gemini`, `open router`), takes the vendor after the command (`omega setup openai`), says where a key comes from and that a pasted key does not appear, and says so when its questions go into a file.
