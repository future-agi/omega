// Types for budgets.mjs (the build script stays plain JavaScript so it runs without a compile step).
export declare const INITIAL_LIMIT_GZIP_BYTES: number;
export declare const AGENT_LIMIT_GZIP_BYTES: number;
export declare const TOTAL_LIMIT_GZIP_BYTES: number;
/** What counts as the page's initial load (quoted in the README's Build section). */
export declare const INITIAL_DEFINITION: string;
/** What counts as an agent's first view (quoted in the README's Build section). */
export declare const AGENT_DEFINITION: string;
/** The modules whose chunks the page of an agent imports as it opens. */
export declare const AGENT_MODULES: readonly string[];
/** The initial files of an esbuild metafile: the entry, its transitive static imports, each preload with its static imports, the entry's stylesheet. */
export declare function initialFiles(
  metafile: { readonly outputs: Readonly<Record<string, { readonly imports: ReadonlyArray<{ readonly path: string; readonly kind: string; readonly external?: boolean }>; readonly cssBundle?: string }>> },
  entry: string,
  preloads?: ReadonlyArray<string>
): Set<string>;
export interface StudioUiBudgetReport {
  readonly initialGzipBytes: number;
  readonly agentGzipBytes: number;
  readonly totalGzipBytes: number;
  readonly initialLimitGzipBytes: number;
  readonly agentLimitGzipBytes: number;
  readonly totalLimitGzipBytes: number;
  readonly problems: string[];
}
export declare function checkStudioUiBudgets(page: {
  readonly indexGzipBytes: number;
  readonly files: ReadonlyArray<{ readonly name: string; readonly gzipBytes: number; readonly initial: boolean; readonly agent?: boolean }>;
}): StudioUiBudgetReport;
