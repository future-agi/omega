# Test fixtures and the speaker-name lint

Fixtures for `@omega/memory` tests use invented content with neutral speaker names.
That is the primary control: no fixture copies a conversation, a speaker, or a
name from a public benchmark.

The speaker-name lint (`src/benchmark-name-lint.test.ts`) is a backstop against
accidental benchmark names. It compares sha256 digests of short word windows in
test files and fixtures with a hashed denylist kept in
`packages/memory/test-fixtures/`, so no listed name appears in clear text.

Deliberate evasion of the lint is a conduct matter outside its scope. The lint
looks for names that slip in by accident; it is not built to defeat a writer who
hides a name on purpose.

Known limits of the lint:

- A name split by regex alternation, such as `/Na(?:me)/`, is not read as one word.
- Escapes that only YAML decodes (`\x41`, `\U00000041`, `\e`) are not decoded.
- A name built at run time by string concatenation is not seen, because the lint
  reads source text and does not run it.
