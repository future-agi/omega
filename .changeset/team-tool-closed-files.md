---
"@omega/cli": patch
---
Changed: a tool your team wrote in the full-screen terminal can no longer read `.env`, `secrets/` and any `.ssh` folder in the project, or the credential stores of your home folder and `~/.omega` when the home folder is the project. The read fails with an error that names the closed path. A file you list in `sandbox.allowRead` is opened for the agent's own tools and commands, not for the code of such a tool; it can still get a value it needs as its input, which the model sees. Before, such a tool could read every file of the project folder. In such a tool the error of a failed read now shows the full path of the file, a call with two mistakes at once may report the other one, and a file name in bytes that are not UTF-8 is an error.
Upgrade: if a tool your team wrote needs one of these files, start Omega with its name in `OMEGA_SHELL_KERNEL_READABLE`, such as `OMEGA_SHELL_KERNEL_READABLE=.env`. A home store is named by its full path, as the error shows it.
