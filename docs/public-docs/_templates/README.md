# Page templates

One template per page type. Copy the one for your page's type to the page's path, then replace its example content. [Writing docs](../contributing/writing-docs.md) explains each type's rules, and the `page-meta` gate checks them.

These files do not build as pages: the site skips directories whose names start with `_`. The docs gates still check them. Every code block here is included from a tested file under `examples/docs/_templates/`, and every output block is re-run by CI. Every command names the test that runs it: a key-gated `*.live.test.ts` when it needs a vendor key. The `core-component` and `integration` templates open with `## When to use` and `## When not to use`, which the `when-to-use` gate checks.

| Type | Template | Example code it includes |
| --- | --- | --- |
| `landing` | [landing.md](landing.md) | none |
| `concept` | [concept.md](concept.md) | none |
| `core-component` | [core-component.md](core-component.md) | `examples/docs/_templates/core-component/` |
| `how-to` | [how-to.md](how-to.md) | `examples/docs/_templates/how-to/` |
| `tutorial` | [tutorial.md](tutorial.md) | `examples/docs/_templates/tutorial/` |
| `recipe` | [recipe.md](recipe.md) | `examples/cookbook/02-tool-calling-agent/` |
| `integration` | [integration.md](integration.md) | `examples/docs/_templates/integration/` |
| `migration` | [migration.md](migration.md) | `examples/docs/_templates/migration/` |
| `troubleshooting` | [troubleshooting.md](troubleshooting.md) | `examples/docs/_templates/troubleshooting/` |
| `reference` | [reference.md](reference.md) | `examples/docs/_templates/core-component/` |
| `meta` | [meta.md](meta.md) | none |

Comments that start with `TEMPLATE:` explain what goes where. Delete them from your page.
