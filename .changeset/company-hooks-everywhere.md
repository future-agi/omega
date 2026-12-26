---
"@omega/cli": patch
---

Fixed: the hooks of the company's settings count in every folder. In a folder that you have not trusted they start in the folder of the company's settings, and no program of the project is started. An event or a field in the company's settings that Omega does not know is left out and named with its file, and the rest runs. When a hook of the company cannot be started, Omega says so once.
