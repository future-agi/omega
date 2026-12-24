---
"@omega/cli": patch
---

Added: in the full-screen chat, `/review --independent` asks one separate reviewer that does not see your conversation, with `--rubric <file>` for your own criteria. It approves only when the reviewer finished, read the whole change and gave a clear "pass"; a blocking finding is always a "fail". When there is no clear verdict, chat says why, shows what the reviewer said, and stores no receipt. A change of more than 120,000 characters is not approved: chat names the files that were not read, so that you can review it in smaller parts. The same goes for binary files, for new files until `git add -N <file>` puts them in, and for files that chat does not read, such as `.env`. It waits at most 5 minutes for the reviewer. In line mode the flag runs a normal review and says so.
