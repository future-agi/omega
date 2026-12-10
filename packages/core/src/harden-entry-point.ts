/**
 * The start-up step every Omega-owned entry point runs (P-POLL ruling 51, layer 1): freeze the intrinsic prototypes
 * with {@link hardenIntrinsics}, unless the operator set `OMEGA_ALLOW_INTRINSIC_MUTATION=1`, in which case it says so
 * loudly on stderr at every start instead.
 *
 * An entry point calls it once, after its module graph has loaded and before it parses its arguments or reads a
 * request, a task or a file. The entry points are listed in docs/public-docs/production/security.md (Process
 * hardening). A library import of `@omega/core` never runs it.
 */
import { hardenIntrinsics, type HardenIntrinsicsReport } from "./harden-intrinsics.js";

/** Set to `1` to skip the freeze (and print the warning). Any other value except empty or `0` is reported and ignored. */
export const OMEGA_ALLOW_INTRINSIC_MUTATION_ENV = "OMEGA_ALLOW_INTRINSIC_MUTATION";

/** Options of {@link hardenOmegaEntryPoint}. */
export interface HardenOmegaEntryPointOptions {
  /** The entry point, as its messages name it: `"omega"`, `"omega-agents"`, `"omega-org"`, ... */
  readonly entry: string;
  /** Where the opt-out is read. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where the warnings go. Default: `process.stderr`. */
  readonly writeWarning?: (text: string) => void;
}

/** What {@link hardenOmegaEntryPoint} did: froze the prototypes, with the report, or skipped the freeze because the operator opted out. */
export type HardenOmegaEntryPointResult =
  | { readonly hardened: true; readonly report: HardenIntrinsicsReport }
  | { readonly hardened: false; readonly reason: "opted-out" };

function defaultEnv(): Readonly<Record<string, string | undefined>> {
  return typeof process === "undefined" ? {} : process.env;
}

function defaultWriteWarning(text: string): void {
  if (typeof process !== "undefined") process.stderr.write(text);
}

/** The warning an opted-out entry point prints at every start. */
export function intrinsicMutationOptOutWarning(entry: string): string {
  return [
    `${entry}: WARNING: ${OMEGA_ALLOW_INTRINSIC_MUTATION_ENV}=1 is set, so ${entry} did NOT freeze the JavaScript built-in prototypes`
      + " (Object.prototype, Array.prototype, Function.prototype and the others).",
    `${entry}: Any code in this process can now add or replace inherited properties on them. A prototype-pollution bug, such as a merge`
      + " of untrusted JSON that follows a \"__proto__\" key, can then give every object an inherited orgId, workspaceId, token or toJSON"
      + " and carry one tenant's data or authority to another.",
    `${entry}: Unset ${OMEGA_ALLOW_INTRINSIC_MUTATION_ENV} unless a dependency that changes a built-in prototype after start-up needs it.`,
    ""
  ].join("\n");
}

/**
 * Freezes the intrinsic prototypes for an Omega-owned entry point, or, when `OMEGA_ALLOW_INTRINSIC_MUTATION=1`, skips
 * the freeze and writes {@link intrinsicMutationOptOutWarning} to stderr. Never silent: a value of the variable other
 * than `1`, `0` or empty is reported, and the freeze happens.
 */
export function hardenOmegaEntryPoint(options: HardenOmegaEntryPointOptions): HardenOmegaEntryPointResult {
  const env = options.env ?? defaultEnv();
  const write = options.writeWarning ?? defaultWriteWarning;
  const raw = env[OMEGA_ALLOW_INTRINSIC_MUTATION_ENV];
  const value = (raw ?? "").trim();
  if (value === "1") {
    write(intrinsicMutationOptOutWarning(options.entry));
    return { hardened: false, reason: "opted-out" };
  }
  if (value !== "" && value !== "0") {
    write(`${options.entry}: ${OMEGA_ALLOW_INTRINSIC_MUTATION_ENV}=${JSON.stringify(raw)} is not 1, so the built-in prototypes are frozen`
      + ` as usual. Set it to 1 to turn the freeze off.\n`);
  }
  return { hardened: true, report: hardenIntrinsics() };
}
