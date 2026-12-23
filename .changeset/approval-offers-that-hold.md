---
"@omega/cli": patch
---

Fixed: an approval card for a command in chat now offers only the choices that will hold. A command on a path outside the workspace offered "this session" and then asked again on the next identical call; its card now offers once, `always` and deny. It offers once or deny when a link is on the way to that path, also with `..` after the link, or when Omega cannot look at the path. A command with code on standard input, hidden characters, a line that could not be checked in advance, or a directory you have not trusted offers once or deny too. These calls, and one that runs in a folder outside the workspace, also ask again where an `always` rule was saved earlier. The card for a `!` line no longer offers "this session", which never applied to it.

Fixed: a path among the arguments of a command that goes through a link in the workspace to a place outside it now counts as outside when `..` follows the link, or when it names a file that does not exist yet. Chat asks about such a command, and `omega web`, which cannot ask, refuses it, as both already did for a file under the link.
