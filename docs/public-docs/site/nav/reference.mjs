/**
 * @module nav/reference: the Reference tab (spec 2.8, CR1, A4.4, amendment A4 E3). The generated
 * pages (`reference/cli.md`, `reference/sdk-api.md`) keep their slugs until R6 and R2 move them
 * with their generators (CR5.4). "Memory chapters" holds the `docs/memory` INCLUDE until S1b.
 */
import { tab } from "./_lib.mjs";

export const REFERENCE = tab("Reference", [
  { title: "Overview", items: [{ page: "reference/index", title: "Navigating the library" }, { title: "Packages", items: ["reference/packages/*"] }] },
  {
    title: "SDK",
    items: [{ page: "reference/sdk/index", title: "Overview" }, { page: "reference/sdk-api", title: "SDK and core exports" }, "reference/sdk/*"]
  },
  { title: "Core API", items: [{ page: "reference/core/index", title: "Overview" }, "reference/core/*", "reference/events", "reference/memory-api"] },
  { title: "CLI", items: [{ page: "reference/cli/index", title: "Overview" }, { page: "reference/cli", title: "Full CLI help", childAnchor: "omega-" }, "reference/cli/*", "reference/exit-codes"] },
  {
    title: "Configuration",
    items: ["reference/configuration", "reference/env", "reference/agent-spec-schema", { title: "File formats", items: ["reference/file-formats/*"] }]
  },
  { title: "Errors", items: [{ page: "reference/errors/index", title: "Overview" }, "reference/errors/*"] },
  { title: "Catalogs", items: ["reference/connector-catalog", "reference/model-prices", "reference/eval-judges"] },
  { title: "Support matrix", items: ["reference/support-matrix", "reference/supported-environments"] },
  { title: "Studio", items: [{ page: "reference/studio-run-tools", title: "Studio run tools" }] },
  { title: "Agents", items: [{ page: "reference/ask-agent-tools", title: "Ask agent tools" }] },
  { title: "Glossary", items: ["reference/glossary", "reference/*"] },
  { title: "Memory chapters", items: [{ page: "reference/memory/index", title: "Overview" }, "reference/memory/*"] }
]);
