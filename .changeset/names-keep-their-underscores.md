---
"@omega/cli": patch
---

Fixed: in the line chat (`omega chat --no-tui`) names keep their underscores. `my_file_name.py` showed as `myfilename.py`, and `__init__.py` as `init.py`.
