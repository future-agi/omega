// Types for vitest-workspace-deps.mjs (plain JavaScript so the vitest configs load it without a build).
import type { UserConfig } from "vitest/config";

type Plugin = NonNullable<UserConfig["plugins"]>[number];

export declare const WORKSPACE_DIST_EXTERNAL: readonly RegExp[];
export declare function reachesIntoDist(text: string): boolean;
export declare function filesThatReachIntoDist(configUrl: string): string[];
export declare function globToRegExp(glob: string): RegExp;
export declare function withWorkspaceDist<T extends UserConfig>(
  configUrl: string,
  config: T,
  options?: { readonly inline?: readonly string[] },
): T;
export declare function cliExcludeInEveryProject(): Plugin;
