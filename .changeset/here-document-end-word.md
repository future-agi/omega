---
"@omega/core": patch
---

Fixed: a command with a here-document that ends at a word with a `$`, such as `cat <<END$x`, is checked as the shell reads it. The lines after such a here-document, and the substitutions in it, are now checked as commands.
