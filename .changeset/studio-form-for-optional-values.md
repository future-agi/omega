---
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: in Omega Studio, one field that may be null (`["string", "null"]`, or `anyOf` with null, as Python's `Optional` and zod's `nullable` write it) no longer takes away the whole input form and every check of it, so an agent whose required fields are empty is not started any more. Such a field is shown as its own type; left empty it is left out, or sent as null when it is required. A field with a union or a `$ref` gets a small JSON box with the reason, beside the other fields. The form and the JSON box now also check `minLength`, `maxLength` and `pattern`, and say when a text does not look like its declared format (a date, a date and time, an email address, a web address, a UUID); that holds no run back. An optional group that nobody filled in no longer asks for its required fields.

A LangGraph graph starts with a part of its state, as in LangGraph: the page no longer asks for the keys its steps write themselves. And a form in which nothing is required shows its fields at once instead of a button for them.
