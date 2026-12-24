---
"@omega/cli": patch
---

Changed: with piped input, `/memory`, `/forget`, `/learned`, `/rollback`, `/audit <id>` and `/dream` no longer end `omega chat` when Omega cannot open the memory file. The command says why on standard output and the chat goes on with the lines after it. The exit status is 1 at the end, as before. After `/memory search`, and after `/audit <id>` in a folder you have not trusted, it stays at 0.

Upgrade: a script that pipes prompts after such a command can now send more model requests than before. To stop at the first failure, run the memory command on its own first and check its exit status, for example `omega chat -p "/memory"`.
