---
"@omega/cli": patch
---

Changed: the first tool of a turn that can write starts sooner in a large repository. Before it, Omega saves the state for `/rewind`; it now reads only the files that changed since the last save, not every file that git tracks.

Fixed: `/rewind` gives each file back with the line ends it had on disk. In a project whose git settings change line ends (`core.autocrlf`, or `eol` in `.gitattributes`), it could also change the line ends of files nobody had touched.
