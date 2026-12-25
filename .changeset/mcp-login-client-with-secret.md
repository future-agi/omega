---
"@omega/cli": patch
---

Fixed: `omega mcp login` works with servers that give each registered client its own secret. It stopped with "registered a confidential client; Omega needs a public client". The secret is kept with the token, in the file only you can read, and is never written to the settings file or shown.
