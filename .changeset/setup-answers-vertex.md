---
"@omega/cli": patch
---

Fixed: `omega setup --answers '{"backend":"vertex"}' --apply` works again without a model in the answers. It stopped with "Cannot read properties of undefined (reading 'trim')"; Omega 1.9.0 took the default model of Vertex, and so does this version.
