---
"@omega/memory": patch
---
Fixed: a `FileMemoryStore` with a configured key file (`encryption: { keyFile }`) refused that file in the moment in which another process was still making it. It now accepts the one temporary name that `omega` itself gives a new key, as a store with the default key file does. Any other second name of a key file is refused as before.
