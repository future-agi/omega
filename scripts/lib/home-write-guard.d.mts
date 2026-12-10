// Types for home-write-guard.mjs (plain JavaScript so the vitest setups load it without a build).
export interface HomeWriteViolation {
  readonly fn: string;
  readonly path: string;
}
export declare function watchedOmegaDirectories(env?: NodeJS.ProcessEnv): string[];
export declare function installHomeWriteGuard(options?: { readonly watched?: readonly string[] }): { readonly watched: readonly string[] };
export declare function takeHomeWriteViolations(): HomeWriteViolation[];
export declare function describeHomeWriteViolations(violations: readonly HomeWriteViolation[]): string;
export declare function absentWatchedDirectories(): string[];
