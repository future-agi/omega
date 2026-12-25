---
"@omega/cli": patch
---

Changed: when a reply of `omega chat` can not be read aloud because OpenAI has ended the voice model, the chat says so and names the way out: another speech server in `OMEGA_SPEECH_BASE_URL`. OpenAI ends `gpt-4o-mini-tts`, the default, on 6 January 2027. It said only that the speech output had failed.

Upgrade: nothing to do now.
