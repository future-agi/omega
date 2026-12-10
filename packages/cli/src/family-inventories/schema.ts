import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `schema` family's command inventory — the ONE list `omega schema --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const SCHEMA_COMMANDS: FamilyCommandInventory = {
  family: "schema",
  lines: [
  { usage: `omega schema agent-spec [--out schemas/agent-spec.schema.json]` },
  { usage: `omega schema agent-interaction-protocol [--out schemas/agent-interaction-protocol.schema.json]` },
  { usage: `omega schema proof-receipt [--out schemas/proof-receipt.schema.json]` },
  { usage: `omega schema runtime-adapter [--out schemas/runtime-adapter.schema.json]` },
  { usage: `omega schema artifacts [--json]` },
  { usage: `omega schema migration-plan --kind agent_spec [--artifact file.json] [--source-version 2026-01-01] [--approved-gates gate-a,gate-b] [--check] [--json]` },
  { usage: `omega schema stamp --kind agent_spec --artifact file.json [--version 2026-05-25] [--out stamped.json]` },
  { usage: `omega schema bindings [--language typescript] [--out-dir sdks/generated] [--json]` },
  { usage: `omega schema sdk-codegen [--language typescript --language go] [--openapi openapi.json] [--out-dir sdks/generated] [--json]`, detail: "With your OpenAPI document, sdk-codegen generates client code for your API in TypeScript, Python or Go; this is not an Omega SDK for Python." },
  { usage: `omega schema sdk-conformance-report --generated-dir sdks/generated --results typescript.results.json --results go.results.json [--quickstart-results <file>] [--result <language:status:count:ref>] [--check] [--json]`, detail: "Pass each language's quickstart results with --quickstart-results <file>; the report lists languages with no quickstart evidence." },
  ]
};
