/**
 * The ONE description of a scaffolded tool.
 *
 * `omega init` emits the same tool twice: as TypeScript in `tools.ts` (for `pnpm start`, which runs
 * through the SDK) and as a declaration in `omega.capabilities.json` (for `omega run`, which builds
 * its registry from the CLI). Two generators reading two tables is how a scaffold ends up with a
 * spec the CLI cannot run; both now read this one.
 */

export interface ScaffoldToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly approval: boolean;
  /** Approval and handoff tools, and tools that act (write, run, create), are high risk and ask before every call; the rest only read or draft. */
  readonly readOnly: boolean;
  /** False for a tool that acts: a second ticket or a second run of a command is not the first one again. */
  readonly idempotent: boolean;
  readonly risk: "low" | "high";
  readonly approvalMode: "never" | "always";
  readonly approvalReason: string;
  /** The `status` the generated stub reports, so both emitters agree on the receipt. */
  readonly stubStatus: "stubbed" | "approval_required";
}

const TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  analyze_table: "Analyze tabular or pricing data and return cited assumptions.",
  approval_request: "Create a reviewable approval request before external action.",
  calendar_lookup: "Look up calendar context inside the approved account boundary.",
  code_interpreter: "Run bounded analysis code in the configured sandbox.",
  create_ticket: "Draft or create a support ticket after approval policy is satisfied.",
  document_search: "Search approved document sources for relevant evidence.",
  draft_response: "Draft an evidence-grounded response for operator review.",
  email_draft: "Draft an email without sending it automatically.",
  extract_pdf: "Extract text and evidence anchors from approved PDF files.",
  file_search: "Search approved workspace files.",
  handoff_to_human: "Prepare a handoff packet for a human operator.",
  lookup_account: "Look up account context inside the approved data boundary.",
  quote_sources: "Return source quotes and citation metadata for evidence review.",
  read_url: "Read an approved URL and summarize relevant evidence.",
  schedule_callback: "Prepare a callback scheduling request for approval.",
  search_docs: "Search reviewed documentation.",
  terminal_exec: "Run an approved terminal command in the configured sandbox.",
  terminal_list: "List files or workspace entries inside the configured sandbox.",
  terminal_read: "Read files inside the configured sandbox.",
  terminal_write: "Write files inside the configured sandbox.",
  web_search: "Search the web or configured search index for evidence."
};

/** The described tools that act once somebody implements them. They ask from the start, so the real one does too. */
const ACTING_TOOLS: ReadonlySet<string> = new Set(["code_interpreter", "create_ticket", "schedule_callback", "terminal_exec", "terminal_write"]);

/** Whether the tool acts. A name this file does not describe can do anything, so it counts as one that acts. */
function isActingToolName(name: string): boolean {
  return ACTING_TOOLS.has(name) || !Object.hasOwn(TOOL_DESCRIPTIONS, name);
}

export function titleFromToolName(name: string): string {
  return name.split(/[_\-\s]+/g).filter(Boolean).map((word) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`).join(" ") || name;
}

export function isApprovalToolName(name: string): boolean {
  return name.includes("approval") || name.includes("human") || name.includes("handoff");
}

export function toolDescription(name: string): string {
  return (
    TOOL_DESCRIPTIONS[name] ??
    `Generated scaffold for ${titleFromToolName(name)}. Replace with a real implementation before production.`
  );
}

export function scaffoldToolDescriptor(name: string): ScaffoldToolDescriptor {
  const approval = isApprovalToolName(name);
  const acts = !approval && isActingToolName(name);
  const asks = approval || acts;
  return {
    name,
    title: titleFromToolName(name),
    description: toolDescription(name),
    approval,
    readOnly: !asks,
    idempotent: !acts,
    risk: asks ? "high" : "low",
    approvalMode: asks ? "always" : "never",
    approvalReason: approval
      ? "Generated approval or handoff tool stub must be reviewed before external action."
      : acts
        ? "This tool changes something, so each call asks first. To run it without asking, set approval.mode to \"never\"."
        : "Generated read-only scaffold tool.",
    stubStatus: approval ? "approval_required" : "stubbed"
  };
}

/**
 * A generated skill's instructions. A SkillManifest is fully declarative, so a scaffolded skill is
 * a REAL skill: it contributes prompt guidance, and it says plainly that it is generated intent
 * rather than reviewed policy.
 */
export function scaffoldSkillInstructions(name: string): string {
  return (
    `Treat "${name}" as capability intent generated from the project brief, not as reviewed policy. ` +
    `When the task calls for ${titleFromToolName(name).toLowerCase()}, plan the step explicitly, use only ` +
    `the tools this agent declares, and cite the evidence each returns. Replace this generated manifest ` +
    `with a reviewed one before release.`
  );
}
