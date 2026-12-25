---
"@omega/cli": patch
---

Fixed: with a local model server, the chat's status line showed a 128k window although the server held far less, and a long chat was shortened too late. Omega now asks Ollama, LM Studio, llama.cpp and vLLM for the window they hold and measures against it; where `--backend ollama` loads the model again with a larger window than Ollama had given it, that larger window counts. A window you set with `omega models edit --context` stays. Against such a window only the tools a request carries are counted.

Upgrade: nothing to do. To measure against another window than the server reports, set it with `omega models edit --context`.
