import type { StudioProjectSource } from "../project/manifest.js";

/**
 * The host's Layout H decision, handed to the worker it starts (serve sets it to "1" in the worker's environment). The worker also
 * reads the child ids from its own environment, the one its bridges read, so either one makes the load refuse.
 */
export const STUDIO_LAYOUT_H_VARIABLE = "OMEGA_LAYOUT_H_CHILD_IDENTITY";

/** The fixed refusal message; the serve pre-check uses the same text (agent-server layout-h.ts). */
export const STUDIO_LAYOUT_H_JS_REFUSAL = "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.";

/** The fixed refusal for a child uid/gid pair that is half set or malformed; the serve pre-check uses the same text. */
export const STUDIO_LAYOUT_H_IDENTITY_REFUSAL =
  "per-deployment child identity is half set or malformed: OMEGA_BRIDGE_CHILD_UID and OMEGA_BRIDGE_CHILD_GID must both be set to whole numbers";

/**
 * The child ids as the bridge reads them (studio-adapter-bridge bridgeChildOwner: both set, whole non-negative numbers). Neither set is
 * not an identity. One set, or a pair that does not parse, refuses the load with one fixed message: nothing says which identity the
 * bridges would run under. Read locally so this load path stays free of the bridge package.
 */
function childIdentityDiffers(environment: NodeJS.ProcessEnv): boolean {
  const field = (name: string): { readonly set: boolean; readonly id: string | undefined } => {
    const value = Object.hasOwn(environment, name) ? environment[name] : undefined;
    const set = typeof value === "string" && value !== "";
    return { set, id: set && /^\d{1,10}$/.test(value) && Number(value) <= 2_147_483_647 ? value : undefined };
  };
  const uid = field("OMEGA_BRIDGE_CHILD_UID"), gid = field("OMEGA_BRIDGE_CHILD_GID");
  if (!uid.set && !gid.set) return false;
  if (uid.id === undefined || gid.id === undefined) {
    process.stderr.write(`Layout H refused studio code worker: ${STUDIO_LAYOUT_H_IDENTITY_REFUSAL}\n`);
    throw new Error(STUDIO_LAYOUT_H_IDENTITY_REFUSAL);
  }
  return Number(uid.id) !== process.getuid?.() || Number(gid.id) !== process.getgid?.();
}

/** The worker's Layout H decision: the host said so (serve's "1"), or the child ids name an identity other than this process's. */
export function studioLayoutH(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment[STUDIO_LAYOUT_H_VARIABLE] === "1" || childIdentityDiffers(environment);
}
/**
 * Under Layout H (the host named a child uid and gid other than its own, or said so in the worker's environment) this worker, which
 * runs as the host, imports no JS or TS project code: a module or JSON declaration fails the load with one fixed message before any
 * module or JSON companion is imported. Python bridges need no project code in the host and load as before. A half-set or malformed
 * id pair refuses the load whatever the project declares. Reads the declarations only; call it before the project's own environment
 * is applied and before any project-core import.
 */
export function refuseHostCodeUnderLayoutH(source: StudioProjectSource, environment: NodeJS.ProcessEnv = process.env): void {
  const differs = childIdentityDiffers(environment);
  if (environment[STUDIO_LAYOUT_H_VARIABLE] !== "1" && !differs) return;
  if (!source.declarations.some((item) => item.type === "module" || item.type === "json")) return;
  process.stderr.write(`Layout H refused studio code worker: ${STUDIO_LAYOUT_H_JS_REFUSAL}\n`);
  throw new Error(STUDIO_LAYOUT_H_JS_REFUSAL);
}
