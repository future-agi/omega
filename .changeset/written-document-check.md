---
"@omega/core": patch
"@omega/cli": patch
---

Added: Omega opens a `.pptx`, `.docx`, `.xlsx`, `.pdf` or `.zip` file that a command or a file tool just wrote, and tells the model in the tool result when the file will not open or will not show its content. Before, slides that no program could open, or that were white, were handed over as done. The result names the fault, such as a part that is missing or a text box without a place, so the model can repair it. A right file changes nothing, nor does one that Omega's own reader does not open while other programs do, such as a file with extra bytes behind its end. No request to the model is added.

Upgrade: the results of `shell`, `terminal_exec` and `file_write` of `@omega/core` can have one more field, `brokenDocument` (`status`, `files`, `message`), only when such a file is broken. Nothing has to be done.
