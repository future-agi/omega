---
"@omega/core": patch
---

Fixed: `apiTools` says when it did not get an OpenAPI document. A URL, the text of a YAML or JSON file, a response or a promise without `await` gave an empty list of tools without a word; it now throws a `TypeError` that says to load and parse the document first. A call without its credential now also names the environment variable to set, or the `credentials` option to pass. It never repeats something in `env` that may be the key itself.

Upgrade: nothing to change for a parsed document. If you pass anything else, load and parse it first; such a call gave no tools before.
