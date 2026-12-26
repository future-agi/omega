---
"@omega/core": patch
"@omega/cli": patch
---

Changed: `omega chat` asks before `git apply`, `git merge-file`, `git checkout-index`, `git archive -o`, `git bundle create`, `git format-patch` and `git diff --output=FILE`, as it does before `cp` and `sed -i`: they write files too. `git checkout-index -f` over all files is refused, and the model is pointed to `git restore .`, which asks first. What only shows, such as `git apply --check`, still asks nothing. `git hook run` asks too: it starts a program that the project chose.

Upgrade: nothing to do.
