---
"@omega/cli": patch
---

Fixed: a rate limit from Groq or the per-minute limit of Google's free tier is no longer reported as an account without credit: chat now says to wait a minute. The other way round, an account without credit at xAI, Z.ai, SiliconFlow or Alibaba Cloud is now called that, where chat said to pick another model, to wait or to "fix the cause above".
