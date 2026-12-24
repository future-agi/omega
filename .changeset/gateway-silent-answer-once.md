---
"@omega/cli": patch
---
Fixed: an answer from the Future AGI gateway (`--backend gateway`) that went silent after some text, a thought or a tool call is asked for once. The gateway may already have charged for it, and until now `omega` asked for it a second time by itself. The part that came stays on screen and the message says how to go on. An answer of which nothing came is still asked for again, as are silent answers from OpenAI and from a server of your own.
