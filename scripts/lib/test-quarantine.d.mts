// Types for test-quarantine.mjs (plain JavaScript so the vitest configs load it without a build).
export interface QuarantineEntry {
  readonly package: string;
  readonly file: string;
  readonly reason: string;
  readonly owner: string;
  readonly issue: string;
  readonly platforms?: readonly NodeJS.Platform[];
}
export declare const REPO_ROOT: string;
export declare const QUARANTINE_PATH: string;
export declare const QUARANTINE_ENV: "OMEGA_TEST_QUARANTINED";
export declare function readQuarantine(path?: string): QuarantineEntry[];
export declare function packageKey(packageDir: string, root?: string): string;
export declare function testDir(packageDir: string): string;
export declare function quarantinedGlobs(
  packageDir: string,
  entries?: readonly QuarantineEntry[],
  root?: string,
  platform?: NodeJS.Platform,
): string[];
export declare function withQuarantine<
  T extends { test?: { include?: string[]; exclude?: string[] } },
>(
  configUrl: string,
  config: T,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly entries?: readonly QuarantineEntry[];
    readonly root?: string;
  },
): T;
