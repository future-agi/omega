---
"@omega/cli": patch
---

Fixed: the chat no longer asks about a command line such as `echo hello > "$HOME/note.txt"` where commands can write only inside the open folder. Your yes did nothing there. `$HOME` and `~` are now read as your home folder, and so is a text that the line itself holds (`cat > ~/note.txt <<'EOF'`). The model reads first how to write the same file with the file tool, and then you are asked once.
