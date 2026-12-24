---
"@omega/cli": patch
---

Fixed: after `/logout` of a provider with several saved accounts, the next message in the same chat uses the key or sign-in that you save with `/login`. Before, the chat asked you to choose the model again. A paid API key after a sign-in still needs that choice.
