---
"@omega/memory": minor
"@omega/cli": minor
---

Added: `FileMemoryStore` takes `journal: true` (or `{ maxEntries, maxBytes }`). A write that only adds records, blocks, links and log entries is then appended as one line to `<file>.journal` instead of rewriting the whole document; any other write, and the write that would take the journal past 256 entries or 1 MiB, rewrites the document with the journal in it and empties the journal. A sealed store seals each line with its key, bound to the document and the line's number. `omega chat` turns it on with `OMEGA_MEMORY_JOURNAL=1`. Off by default: a store without it writes the same bytes as before and creates no journal.

Changed: every `FileMemoryStore` reads a journal it finds beside its document, takes it in on its next rewrite, and scans it when an erase is checked, whatever its own option says. A journal whose lines name a document version another release replaced is not replayed: the next write moves it to `<file>.journal.stale-<hex>`, and `loadReport().staleJournals` lists it. A dream keeps the document's bytes for its rollback only while the journal is empty. A `.journal` beside a project memory counts as the memory's own file when Omega asks whether the memory came with the project.

Upgrade: a release from before the journal reads only the document. Before you go back to one, unset `OMEGA_MEMORY_JOURNAL` (or turn the option off) and write once; that write empties the journal. Back up `<file>.journal` before the document, or after such a write.
