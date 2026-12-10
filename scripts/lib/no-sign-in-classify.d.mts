// Types for no-sign-in-classify.mjs (plain JavaScript so every runner loads it without a build).
export interface SignInLookupOptions {
  readonly cwd?: string;
  readonly pathValue?: string;
  readonly standInRoots?: readonly string[];
}
export declare function defaultStandInRoots(): string[];
export declare function resolveCommand(command: string, options?: { cwd?: string; pathValue?: string }): string | undefined;
export declare function shellCommandWords(script: string): { command: string; args: string[] }[];
export declare function classifyCommand(command: string, args?: readonly string[], options?: SignInLookupOptions): string | undefined;
export declare function classifyShell(script: string, options?: SignInLookupOptions): string | undefined;
