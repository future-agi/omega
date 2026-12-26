---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega deploy` and the Python client no longer refuse a file because of a connection URI whose password is only a placeholder, such as `{pw}`, `{os.environ["DB_PW"]}`, `${PW}`, `$PW`, `%s`, `%(pw)s` or `<password>`. A real value next to a placeholder is still refused. The upload does not check files ending in `.example`, as `.sample` and `.template` files; `omega deploy --dry-run` still reads them. `omega deploy --dry-run` takes the same placeholders, and keys that are read from the environment.

Upgrade: nothing to do. When the Python client refuses a file, its message now names `secret_refs` and `allow_secret_files`.
