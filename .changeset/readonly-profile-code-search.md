---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the agent can search code again under a permission profile that limits the network, such as the built-in `readonly` and `ci-strict`, on a Linux host that restricts user namespaces (the default on Ubuntu 24.04). `grep` and `find_files` were refused there with "Sandbox network 'none' cannot be enforced", so the agent had to list and read files one by one. They need no network, so they now run, with and without ripgrep. Protected paths stay out of the results: `.env`, its variants such as `.env.local`, and `.ssh` in every folder, and `.git`, `.omega` and `secrets` at the top of the workspace. Two exceptions: files you list in `sandbox.allowRead`, and, for a script with full access where nobody can answer, `.env.<name>` files and a `.env` in a subfolder. Every shell command is still refused.

Upgrade: nothing to do. In `@omega/core`, a `LocalSandbox` whose `network` is `"none"` or `"egress"` on a Linux host that cannot enforce it now runs the built-in `grep` and `find_files` instead of refusing them. There a search starts only the programs of the system folders (`/usr/bin`, `/usr/local/bin` and the like), never one from another folder of `PATH`, and reads no shell startup file; ripgrep installed anywhere else, such as in `~/.cargo/bin`, is not used, and `grep` and `find` search instead. Where no system folder outside the workspace has `bash`, the search is refused as before. To keep an agent from searching, leave the two tools out of its tool list.
