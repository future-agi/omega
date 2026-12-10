/**
 * USAGE TEXT DERIVED FROM AN OPTION TABLE.
 *
 * Two help defects in a row came from the same shape: a hand-written usage string and the argument
 * parser drifting apart. `omega memory --help` showed a `memory put` example that omitted the
 * REQUIRED `--importance` and therefore failed when run verbatim (OMEGA-QA-005); `omega deployment
 * --help` never mentioned the `--adapter` flag its own adapter-readiness check demands, so the
 * documented invocation exited 1 with `missing_adapter` (OMEGA-QA-024).
 *
 * A command declares its options once, as data. The usage line, the option list and the example are
 * rendered from that table, and a test can assert the table matches what the parser reads — the
 * documentation cannot silently fall behind the contract.
 */

export interface CliOption {
  /** The canonical flag, including the leading dashes. */
  readonly flag: string;
  /** Placeholder for the flag's value, e.g. `<0..1>`. Omit for a boolean flag. */
  readonly value?: string;
  /** Required options appear bare in the usage line; optional ones appear in [brackets]. */
  readonly required?: boolean;
  /**
   * Required only in a named situation, e.g. "the scope is workspace". Such an option stays
   * bracketed in the synopsis but IS included in the rendered example, because the example must be
   * runnable as printed — an example that omits a conditionally required flag is the exact defect
   * this module exists to prevent.
   */
  readonly requiredWhen?: string;
  /** Alternative spellings the parser also accepts. Documented so nothing is undiscoverable. */
  readonly aliases?: readonly string[];
  /** One line, shown in the option list. */
  readonly summary: string;
  /** Documented default, shown as `(default: …)`. */
  readonly defaultValue?: string;
  /** An illustrative value used when rendering the runnable example. */
  readonly exampleValue?: string;
}

export interface CliCommandUsage {
  /** The command as typed, e.g. `omega memory put`. */
  readonly command: string;
  /** Positional arguments, in order, already bracketed by the caller if optional. */
  readonly positionals?: readonly string[];
  readonly summary?: string;
  readonly options: readonly CliOption[];
  /** Extra prose printed under the option list. */
  readonly notes?: readonly string[];
}

function renderFlag(option: CliOption): string {
  return option.value === undefined ? option.flag : `${option.flag} ${option.value}`;
}

/** The one-line synopsis: required options bare, optional ones in brackets. */
export function renderUsageLine(usage: CliCommandUsage): string {
  const parts = [usage.command, ...(usage.positionals ?? [])];
  for (const option of usage.options) {
    parts.push(option.required === true ? renderFlag(option) : `[${renderFlag(option)}]`);
  }
  return parts.join(" ");
}

/** Every flag the command accepts, canonical names and aliases alike. */
export function allFlags(usage: CliCommandUsage): string[] {
  return usage.options.flatMap((option) => [option.flag, ...(option.aliases ?? [])]);
}

/** Just the required flags — what a caller MUST pass for the command to run. */
export function requiredFlags(usage: CliCommandUsage): string[] {
  return usage.options.filter((option) => option.required === true).map((option) => option.flag);
}

/**
 * A runnable example: every required option with its example value, and nothing optional. Rendering
 * it from the same table is what keeps a copied example from failing on a missing required flag.
 */
export function renderExample(usage: CliCommandUsage): string {
  const parts = [usage.command, ...(usage.positionals ?? []).filter((token) => !token.startsWith("["))];
  for (const option of usage.options) {
    // Conditionally required options are included too: the example has to run as printed.
    if (option.required !== true && option.requiredWhen === undefined) {
      continue;
    }
    parts.push(
      option.value === undefined ? option.flag : `${option.flag} ${option.exampleValue ?? option.value}`
    );
  }
  return parts.join(" ");
}

/** Pad to the column, and never let a long label run into its summary. */
/** `value` padded to `width`, always followed by at least two spaces (a label one short of the cap kept only one). */
function padTo(value: string, width: number): string {
  return value.length + 2 > width ? `${value}  ` : `${value}${" ".repeat(width - value.length)}`;
}

/** The aligned per-option list, required options first so the mandatory contract reads first. */
export function renderOptionList(usage: CliCommandUsage, indent = "  "): string[] {
  const ordered = [
    ...usage.options.filter((option) => option.required === true),
    ...usage.options.filter((option) => option.required !== true)
  ];
  const labels = ordered.map((option) => {
    const aliases = (option.aliases ?? []).length > 0 ? `, ${(option.aliases ?? []).join(", ")}` : "";
    return `${renderFlag(option)}${aliases}`;
  });
  const width = Math.min(38, Math.max(0, ...labels.map((label) => label.length)) + 2);
  return ordered.map((option, index) => {
    const required = option.required === true
      ? "(required) "
      : option.requiredWhen !== undefined
        ? `(required when ${option.requiredWhen}) `
        : "";
    const fallback = option.defaultValue !== undefined ? ` (default: ${option.defaultValue})` : "";
    return `${indent}${padTo(labels[index] ?? "", width)}${required}${option.summary}${fallback}`;
  });
}

/** The full help block for one command: synopsis, summary, options, example, notes. */
export function renderCommandHelp(usage: CliCommandUsage, indent = "  "): string {
  const lines: string[] = [`${indent}${renderUsageLine(usage)}`];
  if (usage.summary !== undefined) {
    lines.push(`${indent}${indent}${usage.summary}`);
  }
  lines.push(...renderOptionList(usage, `${indent}${indent}`));
  const example = renderExample(usage);
  if (example !== usage.command) {
    lines.push(`${indent}${indent}Example: ${example}`);
  }
  for (const note of usage.notes ?? []) {
    lines.push(`${indent}${indent}${note}`);
  }
  return lines.join("\n");
}
