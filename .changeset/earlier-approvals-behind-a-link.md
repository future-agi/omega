---
"@omega/cli": patch
---

Security: saved approvals count in the project they were given in, also when a link connects `.omega` to another project. From a linked folder, "always" and `/permissions revoke` leave the rules of the other folder as they are: "always" lasts for the session there, and one line says where the rules lie.

Upgrade: if you linked one `.omega` into several projects yourself, give a project a `.omega` folder of its own to save answers for it. Do that too if you saved or revoked approvals there with 1.10 or 1.11: approvals from before 1.10 can still be in use in that folder until then. A git worktree that shares the `.omega` of its checkout goes on using the answers saved there; save and revoke them in the checkout. While the checkout has no saved approvals yet, "always" in the worktree is still saved, for the worktree alone. A link to a folder that holds nothing but `.omega` works as before.
