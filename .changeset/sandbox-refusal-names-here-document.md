---
"@omega/core": patch
---

Changed: when a rule for commands is set (`commandApproval` of a `LocalSandbox` or `DockerSandbox`), a table of JSON in quotes in one command, even a small one, can be refused as too large to check. Write it with a here-document, `cat > FILE <<'EOF'`, as the refusal says; with an allow list, that line needs an allow rule of its own.
