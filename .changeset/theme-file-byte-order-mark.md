---
"@omega/cli": patch
---

Fixed: a theme file in `~/.omega/themes` or in a plugin is used when Notepad or Windows PowerShell saved it as UTF-16, or as UTF-8 with a byte order mark. Before, it was reported as invalid JSON. When a command such as `omega models add` changes a `models.yaml` that was saved in one of these ways, the file is UTF-8 with a byte order mark afterwards, so Windows editors still read it right.
