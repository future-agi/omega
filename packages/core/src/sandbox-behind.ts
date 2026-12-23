/** A sandbox made for one call around another one: what is learned about the one behind it (which flags its node takes) is kept for that one. */
import type { Sandbox } from "./types.js";

const behind = new WeakMap<Sandbox, Sandbox>();

/** `wrapper` runs its commands in `sandbox`. Returns `wrapper`. */
export function standsBefore(wrapper: Sandbox, sandbox: Sandbox): Sandbox {
  behind.set(wrapper, sandboxBehind(sandbox));
  return wrapper;
}

/** The sandbox a per-call wrapper runs its commands in, or `sandbox` itself. */
export function sandboxBehind(sandbox: Sandbox): Sandbox {
  return behind.get(sandbox) ?? sandbox;
}
