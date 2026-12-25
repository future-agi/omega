---
"@omega/cli": patch
---

Fixed: `omega login`, `omega setup`, `/login` in the chat and `omega doctor --online` now find a wrong key for AI21, AI/ML API, Deep Infra, Featherless, Hugging Face, OpenCode, Poe and Sarvam, and login and setup do not save it. These providers show their model list to anybody, so before, a wrong key was saved and the first message failed. Omega now asks for something that needs the key and costs nothing: who the key belongs to, the plan or balance, or a list of your own files. Omega knows no such request for NVIDIA and SambaNova: their key is saved as before, and `omega login` and `/login` now say that it was not checked and that your first question will show whether it works. When a provider cannot be reached, nothing changes: the key is saved.
