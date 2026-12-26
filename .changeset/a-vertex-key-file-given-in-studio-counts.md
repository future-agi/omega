---
"@omega/studio": patch
"@omega/studio-protocol": patch
"@omega/cli": patch
---

Fixed: the path of a Google Vertex AI key file that you give on Studio's page is used by the next run. Studio had accepted a good file and then said that it refused to start its worker, however often you pressed Continue; Studio's own sample projects, started without a key, ask for exactly that file. It also counts now when the shell names another key file, and forgetting it brings that one back. A project that names its key file in `OMEGA_VERTEX_CREDS` or `OMEGA_VERTEX_SA` in its own env is told to use `GOOGLE_APPLICATION_CREDENTIALS`.
