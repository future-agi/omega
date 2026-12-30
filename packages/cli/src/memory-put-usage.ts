import type { CliCommandUsage } from "./cli-option-table.js";

/**
 * The option table for `omega memory put`, and the single source its help text is rendered from.
 *
 * `--importance` is REQUIRED and deliberately has no default: it is the caller's judgment of how
 * much a fact matters and it drives ranking, so inventing one would quietly distort recall. The
 * help used to omit it from both the usage line and the example, so a user who copied the shown
 * shape got a refusal (OMEGA-QA-005). Keeping the requirement and fixing the documentation is the
 * honest repair; the table is what the help renders, so they cannot drift again.
 */
export const MEMORY_PUT_USAGE: CliCommandUsage = {
  command: "omega memory put",
  summary: "Store one memory record.",
  options: [
    {
      flag: "--content",
      value: '"..."',
      required: true,
      summary: "The fact to store (or use --content-file).",
      exampleValue: '"Production requires two approvals"'
    },
    {
      flag: "--importance",
      value: "<0..1>",
      required: true,
      summary: "How much this fact matters. Drives ranking; never defaulted.",
      exampleValue: "0.8"
    },
    {
      flag: "--content-file",
      value: "<path|->",
      summary: "Read the content from a file, or from stdin with -."
    },
    { flag: "--scope", value: "<user|agent|workspace|org|session|global>", summary: "Memory scope.", defaultValue: "workspace" },
    { flag: "--kind", value: "<semantic|procedural|episodic>", summary: "Record kind." },
    {
      // The store binds a tenant-scoped record to its tenant ON WRITE and refuses otherwise, so an
      // example without this flag cannot run under the default scope.
      flag: "--workspace-id",
      value: "<id>",
      requiredWhen: "--scope is workspace (the default)",
      summary: "Workspace this record belongs to. A workspace-scoped record is bound to it on write.",
      exampleValue: "my-workspace"
    },
    { flag: "--agent-id", value: "<id>", summary: "Agent this record belongs to. Required when --scope is agent." },
    { flag: "--session-id", value: "<id>", summary: "Session this record belongs to. Required when --scope is session." },
    { flag: "--org-id", value: "<id>", summary: "Organization this record belongs to. Required when --scope is org." },
    { flag: "--owner-id", value: "<id>", aliases: ["--user", "--user-id"], summary: "Owning user. Required when --scope is user." },
    { flag: "--tag", value: "<tag>", aliases: ["--tags"], summary: "Repeatable tag." },
    { flag: "--metadata", value: "<json>", summary: "JSON object stored alongside the record." },
    {
      // Every put is provenance-stamped (see memory-put-provenance.ts); these two only re-attribute
      // it. The flag was undocumented AND unparsed before GATE-RW-207, so `--provenance-source qa`
      // exited 0 having stored nothing.
      flag: "--provenance-source",
      value: "<runtime|learning|tool|conversation|user|unified-mind|import|society|unknown>",
      summary: "Subsystem that minted this write. Recorded verbatim.",
      defaultValue: "user"
    },
    {
      flag: "--provenance-note",
      value: '"..."',
      summary: "Free-form note on the provenance header.",
      defaultValue: '"omega memory put"'
    },
    {
      // L08-11: the store screens every put by default (secrets refuse, personal data is masked).
      flag: "--no-write-gate",
      summary: "Store the content as given. Without it, a detected secret pattern refuses the write and personal data is masked."
    },
    {
      // Masking is never silent: a masked put prints what it masked and names this flag.
      flag: "--no-redact-pii",
      summary: "Keep personal data (email addresses, E.164 / formatted international and 10-digit national phone numbers, card numbers) as written; unformatted local/short numbers are left untouched. A detected secret pattern still refuses the write."
    },
    { flag: "--store", value: "<path>", summary: "Memory store file.", defaultValue: ".omega/memory.json" },
    { flag: "--json", summary: "Print the receipt as JSON." }
  ]
};
