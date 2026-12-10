// Which assistant (preset) a run may use under omega serve: one concern. The serve front decides, for each run a request
// starts, whether its caller may read the one preset that run will use (the named one, else the entry's default, else none),
// and forwards those decisions in `x-omega-preset-decision`: a JSON array of `{"id": "<preset id>" | null, "readable": boolean}`,
// one per run, in request order. Studio resolves the run's preset itself and checks it against the decision: a request with no
// decision, or a malformed one, starts nothing (403); a preset the front did not decide on starts nothing (403); a preset the
// caller may not read is answered as an unknown id. Outside omega serve there is no decision and nothing is checked.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";

export const STUDIO_PRESET_DECISION_HEADER = "x-omega-preset-decision";

/** The front's read decision on the one preset a run uses (`id`; null: the run uses none). */
export interface StudioPresetDecision {
  readonly id: string | null;
  readonly readable: boolean;
}

/**
 * The decisions a run start carries: `undefined` outside omega serve, where nothing is decided. Under omega serve a request that
 * reaches Studio without the front's decision is refused here, before anything starts; so is a decision the front's proxy did not
 * write cleanly.
 */
export function studioPresetDecisions({ req, state }: Pick<StudioRouteContext, "req" | "state">): readonly StudioPresetDecision[] | undefined {
  if (state.identity?.mode !== "serve") return undefined;
  const raw = req.rawHeaders ?? [];
  const values: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === STUDIO_PRESET_DECISION_HEADER) values.push(raw[index + 1]!);
  if (values.length === 0) throw presetNotDecided();
  let parsed: unknown;
  try { parsed = values.length === 1 ? JSON.parse(values[0]!) : undefined; } catch { parsed = undefined; }
  if (!Array.isArray(parsed) || !parsed.every(isDecision)) throw presetNotDecided();
  return parsed.map((item: StudioPresetDecision) => ({ id: item.id, readable: item.readable }));
}

function isDecision(value: unknown): value is StudioPresetDecision {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const id = Object.hasOwn(value, "id") ? (value as { id: unknown }).id : undefined;
  const readable = Object.hasOwn(value, "readable") ? (value as { readable: unknown }).readable : undefined;
  return keys.length === 2 && (id === null || (typeof id === "string" && id.length > 0)) && typeof readable === "boolean";
}

/**
 * Whether the run may use `candidate`, the preset it resolves (the named one, else the entry's default; null: none). Under omega
 * serve (`serve`) the run needs the front's decision on that exact id: none at all, or one for another id, refuses the start.
 * Outside omega serve (no decisions) every preset is usable here; scope and existence are checked by the caller.
 */
export function studioPresetReadable(serve: boolean, decisions: readonly StudioPresetDecision[] | undefined, candidate: string | null): boolean {
  if (decisions === undefined) {
    if (serve) throw presetNotDecided();
    return true;
  }
  const decided = decisions.find((item) => item.id === candidate);
  if (decided === undefined) {
    throw new StudioProtocolError("invalid_request", "The run's assistant is not the one decided for it; nothing was started", 403);
  }
  return decided.readable;
}

function presetNotDecided(): StudioProtocolError {
  return new StudioProtocolError("invalid_request", "The run's assistant was not decided; nothing was started", 403);
}
