---
"@omega/cli": patch
---

Fixed: when `omega dev` refuses a module outside the project folder, such as a package installed in the root of an npm or pnpm workspace, it now also says what to do: run it in the folder that holds both, which it names, or bring the file into the project.
