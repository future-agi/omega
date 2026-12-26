/**
 * A runtime remembers what its tools were called with, for later messages: the call that worked (core's runtime-tool-skill.ts)
 * and the ones that were tried (runtime-curiosity.ts). It lives as long as the program, so a chat that was deleted went on in
 * it. The two parts begin anew then, built as they were at the start.
 */
import type { OmegaRuntime } from "@omega/core";

type Remembering = Pick<OmegaRuntime, "curiosity" | "toolSkill">;

const built = new WeakMap<OmegaRuntime, () => Partial<Remembering>>();

export function remembersCalls(runtime: OmegaRuntime, build: () => Partial<Remembering>): void {
  built.set(runtime, build);
}

export function forgetCalls(runtime: OmegaRuntime): void {
  const anew = built.get(runtime)?.();
  if (anew === undefined) return;
  const parts = runtime as { -readonly [Part in keyof Remembering]: Remembering[Part] };
  if (parts.curiosity !== undefined) parts.curiosity = anew.curiosity;
  if (parts.toolSkill !== undefined) parts.toolSkill = anew.toolSkill;
}
