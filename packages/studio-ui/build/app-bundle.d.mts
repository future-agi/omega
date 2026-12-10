// Types for app-bundle.mjs (the build script stays plain JavaScript so it runs without a compile step).
import type { StudioUiBudgetReport } from "./budgets.mjs";
export declare const NONCE_PLACEHOLDER: string;
export declare const EMBEDDERS_PLACEHOLDER: string;
export declare const SERVE_TOKEN_PLACEHOLDER: string;
/**
 * The page's index.html for the entry script and style names under /assets/, the chunk-retry attributes on
 * #studio-module (` data-<entry>="<file>"` pairs; none by default), and the chunks it preloads.
 */
export declare function indexHtml(script: string, style: string, retries?: string, preloads?: ReadonlyArray<string>): string;
/** A built chunk's text with its import index line (`// studio-imports:`) in front, read by src/app/chunk-reimport.ts. */
export declare function indexImports(ts: typeof import("typescript"), name: string, text: string): string;
export declare function buildStudioUiApp(options: { packageRoot: string; appDir: string }): Promise<{
  readonly protocol: "studio-ui-assets/1";
  readonly files: ReadonlyArray<{ name: string; contentType: string; bytes: number; gzipBytes: number; initial: boolean }>;
  readonly budgets: Omit<StudioUiBudgetReport, "problems">;
}>;
export declare const PRELOADED_MODULES: ReadonlyArray<string>;
export declare function esmFacades(requireHere: NodeJS.Require): import("esbuild").Plugin;
export declare function pureXyflowComponents(): import("esbuild").Plugin;
export declare function pureProtocolEnums(): import("esbuild").Plugin;
