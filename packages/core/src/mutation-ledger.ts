/**
 * General Mutation Ledger (`MutationLedger`).
 *
 * Records state-mutating tool, file, git, and API operations during an agent session so both
 * pre-completion verification gates and TUI/Console trace viewers can inspect exact side effects.
 */

export type MutationCategory = "file" | "git" | "api" | "shell" | "memory" | "other";

export interface MutationEntryInput {
  readonly category: MutationCategory;
  readonly action: string;
  readonly target: string;
  readonly toolName?: string | undefined;
  readonly summary?: string | undefined;
  readonly reversible?: boolean | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface MutationEntry {
  readonly id: string;
  readonly timestampMs: number;
  readonly category: MutationCategory;
  readonly action: string;
  readonly target: string;
  readonly toolName?: string | undefined;
  readonly summary?: string | undefined;
  readonly reversible: boolean;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface MutationSummary {
  readonly totalMutations: number;
  readonly byCategory: Readonly<Record<MutationCategory, number>>;
  readonly uniqueTargets: readonly string[];
  readonly irreversibleCount: number;
  readonly markdown: string;
}

export type MutationLedgerListener = (entry: MutationEntry) => void;

export interface MutationLedgerOptions {
  readonly now?: () => number;
  readonly idFactory?: () => string;
  readonly onMutation?: MutationLedgerListener;
}

export class MutationLedger {
  private readonly entries: MutationEntry[] = [];
  private readonly listeners = new Set<MutationLedgerListener>();
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private seq = 0;

  constructor(options: MutationLedgerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => `mut_${++this.seq}`);
    if (options.onMutation) {
      this.listeners.add(options.onMutation);
    }
  }

  subscribe(listener: MutationLedgerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  recordMutation(input: MutationEntryInput): MutationEntry {
    const entry: MutationEntry = {
      id: this.idFactory(),
      timestampMs: this.now(),
      category: input.category,
      action: input.action.trim(),
      target: input.target.trim(),
      toolName: input.toolName,
      summary: input.summary,
      reversible: input.reversible ?? true,
      metadata: input.metadata,
    };
    this.entries.push(entry);
    for (const listener of this.listeners) {
      listener(entry);
    }
    return entry;
  }

  getMutations(filter?: {
    readonly category?: MutationCategory;
    readonly target?: string;
  }): readonly MutationEntry[] {
    if (!filter) return [...this.entries];
    return this.entries.filter((entry) => {
      if (filter.category !== undefined && entry.category !== filter.category) return false;
      if (filter.target !== undefined && entry.target !== filter.target) return false;
      return true;
    });
  }

  summarizeMutations(): MutationSummary {
    const byCategory: Record<MutationCategory, number> = {
      file: 0,
      git: 0,
      api: 0,
      shell: 0,
      memory: 0,
      other: 0,
    };
    const targets = new Set<string>();
    let irreversibleCount = 0;

    for (const entry of this.entries) {
      byCategory[entry.category] += 1;
      if (entry.target) targets.add(entry.target);
      if (!entry.reversible) irreversibleCount += 1;
    }

    const lines =
      this.entries.length === 0
        ? ["No state mutations recorded."]
        : this.entries.map(
            (e, i) =>
              `${i + 1}. [${e.category}] ${e.action} -> ${e.target}${e.summary ? ` (${e.summary})` : ""}${e.reversible ? "" : " [irreversible]"}`,
          );

    return {
      totalMutations: this.entries.length,
      byCategory,
      uniqueTargets: Array.from(targets),
      irreversibleCount,
      markdown: lines.join("\n"),
    };
  }

  clear(): void {
    this.entries.length = 0;
  }
}
