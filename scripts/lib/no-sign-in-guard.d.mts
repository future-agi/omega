// Types for no-sign-in-guard.mjs (plain JavaScript so every runner loads it without a build).
export {
  classifyCommand,
  classifyShell,
  defaultStandInRoots,
  resolveCommand,
  shellCommandWords
} from "./no-sign-in-classify.mjs";
export type { SignInLookupOptions } from "./no-sign-in-classify.mjs";
export declare class SignInBlockedError extends Error {}
export declare const SIGN_IN_GUARD_REPORT_ENV: "OMEGA_SIGN_IN_GUARD_REPORT";
export declare function signInGuardNodeOption(preloadUrl?: string): string;
export declare function withSignInGuardNodeOptions(current?: string, preloadUrl?: string): string;
export declare function withoutSignInGuardNodeOptions(current?: string, preloadUrl?: string): string;
export declare function signInGuardInstalled(): boolean;
export declare function takeSignInViolations(): string[];
export declare function describeSignInViolations(violations: readonly string[]): string;
export declare function installSignInGuard(options?: { standInRoots?: readonly string[]; ownReports?: boolean }): void;
